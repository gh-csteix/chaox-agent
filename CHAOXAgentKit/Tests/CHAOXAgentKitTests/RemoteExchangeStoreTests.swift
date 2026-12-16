@testable import CHAOXAgentKit
import Foundation
import Testing

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) static var handler: ((URLRequest, Data?) throws -> (Int, Data))?

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let currentHandler: ((URLRequest, Data?) throws -> (Int, Data))? = Self.lock.withLock {
            Self.handler
        }

        let bodyData: Data? = {
            if let direct = self.request.httpBody {
                return direct
            }
            guard let stream = self.request.httpBodyStream else { return nil }
            stream.open()
            defer { stream.close() }
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let readCount = stream.read(&chunk, maxLength: chunk.count)
                if readCount > 0 {
                    buffer.append(chunk, count: readCount)
                } else {
                    break
                }
            }
            return buffer.isEmpty ? nil : buffer
        }()

        do {
            guard let currentHandler else {
                throw AgentExchangeError.remoteRequestFailed(statusCode: 500, message: "No stub configured")
            }
            let (statusCode, data) = try currentHandler(self.request, bodyData)
            let response = HTTPURLResponse(
                url: self.request.url!,
                statusCode: statusCode,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: data)
            self.client?.urlProtocolDidFinishLoading(self)
        } catch {
            self.client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Suite("Remote AgentExchangeStore", .serialized)
struct RemoteExchangeStoreTests {
    private final class DelayedResponse: @unchecked Sendable {
        let release = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var requests = 0
        var count: Int { self.lock.withLock { self.requests } }

        func waitUntilStarted() async throws {
            let deadline = ContinuousClock.now + .seconds(3)
            while self.count == 0 {
                guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
                try await Task.sleep(for: .milliseconds(5))
            }
        }

        func waitForFirstRequest() throws {
            let first = self.lock.withLock {
                self.requests += 1
                return self.requests == 1
            }
            if first {
                guard self.release.wait(timeout: .now() + 4) == .success else {
                    throw URLError(.timedOut)
                }
            }
        }

        func response() throws -> (Int, Data) {
            try self.waitForFirstRequest()
            let status = AgentRemoteStatusResponse(
                app: .sx, configured: true, permission: .appendOnly,
                pendingInboxCount: 9, recentReceipts: [], tokenMode: .split
            )
            return (200, try AgentJSONCoding.encoder.encode(status))
        }
    }

    @Test("Late status cannot restore the previous endpoint", arguments: [true, false])
    func ignoresStatusFromReplacedConnection(disconnect: Bool) async throws {
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: "SwitchTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        let delay = DelayedResponse()
        StubURLProtocol.handler = { _, _ in try delay.response() }
        defer { StubURLProtocol.handler = nil }
        try await store.saveRemoteConfiguration(urlString: "https://first.example", token: "fixture")
        let old = Task { await store.loadStatus() }
        try await delay.waitUntilStarted()
        if disconnect {
            await store.clearRemoteConfiguration()
        } else {
            try await store.saveRemoteConfiguration(urlString: "https://second.example", token: "fixture")
        }
        delay.release.signal()
        let returned = await old.value
        let current = await store.cachedStatus()
        #expect(returned == current)
        #expect(current.remoteEndpointURL == (disconnect ? nil : "https://second.example"))
        #expect(current.pendingInboxCount == 0)
        #expect(current.tokenMode == .legacy)
        #expect(current.lastError == nil)
    }

    @Test("Overlapping status readers share the same request and cancel independently")
    func concurrentReadersShareStatus() async throws {
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: "SharedTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        try await store.saveRemoteConfiguration(urlString: "https://first.example", token: "fixture")
        let delay = DelayedResponse()
        StubURLProtocol.handler = { _, _ in try delay.response() }
        defer { StubURLProtocol.handler = nil }
        let first = Task { await store.loadStatus() }
        try await delay.waitUntilStarted()
        let second = Task { await store.loadStatus(receiptLimit: 100) }
        let leaving = Task { await store.loadStatus() }
        try await Task.sleep(for: .milliseconds(50))
        leaving.cancel()
        let cached = await leaving.value
        delay.release.signal()
        let active = await first.value
        #expect(cached.pendingInboxCount == 0 && cached.lastError == nil)
        #expect(active.pendingInboxCount == 9)
        #expect(await second.value == active)
        #expect(delay.count == 1)
        _ = await store.loadStatus()
        #expect(delay.count == 2)
    }

    @Test("A late deletion response cannot clear a replacement configuration")
    func lateWipePreservesNewConnection() async throws {
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: "WipeTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        let delay = DelayedResponse()
        StubURLProtocol.handler = { request, _ in
            #expect(request.url?.host == "old.example")
            try delay.waitForFirstRequest()
            return (200, Data(#"{"cleared":true}"#.utf8))
        }
        defer { StubURLProtocol.handler = nil }
        try await store.saveRemoteConfiguration(urlString: "https://old.example", token: "fixture")
        let wipe = Task { try await store.wipeRemoteAndClearConfiguration() }
        try await delay.waitUntilStarted()
        let queued = Task { try await store.wipeRemoteAndClearConfiguration() }
        queued.cancel()
        await #expect(throws: CancellationError.self) { try await queued.value }
        try await store.saveRemoteConfiguration(urlString: "https://new.example", token: "other")
        delay.release.signal()
        await #expect(throws: CancellationError.self) { try await wipe.value }
        #expect(await store.savedRemoteURLString() == "https://new.example")
        #expect(await store.savedRemoteToken() == "other")
        #expect(delay.count == 1)
    }

    @Test("Disabling exchange while awaiting the inbox skips the handler and acknowledgement")
    func pausedInboxSkipsHandler() async throws {
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: "PauseTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        let delay = DelayedResponse()
        StubURLProtocol.handler = { _, _ in
            try delay.waitForFirstRequest()
            let envelope = AgentInboxEnvelope(
                requestId: "delayed", app: .sx, operation: "record_expense", createdAt: Date(), payload: [:]
            )
            let inbox = AgentRemoteInboxResponse(app: .sx, permission: .appendOnly, envelopes: [envelope])
            return (200, try AgentJSONCoding.encoder.encode(inbox))
        }
        defer { StubURLProtocol.handler = nil }
        try await store.saveRemoteConfiguration(urlString: "https://old.example", token: "fixture")
        let read = Task {
            try await store.processInbox { _ in
                Issue.record("A paused exchange must not apply an envelope")
                return .failed(errorCode: "unexpected", message: "Paused")
            }
        }
        try await delay.waitUntilStarted()
        await store.setPermission(.disabled)
        delay.release.signal()
        await #expect(throws: CancellationError.self) { try await read.value }
        let status = await store.cachedStatus()
        #expect(status.permission == .disabled && status.lastError == nil)
        #expect(delay.count == 1)
    }

    @Test("CSTEIX does not import an article delta from a former connection")
    func ignoresDisplacedDelta() async throws {
        let store = AgentExchangeStore(
            app: .csteix, defaultsSuiteName: "ArticleTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        let delay = DelayedResponse()
        StubURLProtocol.handler = { _, _ in
            try delay.waitForFirstRequest()
            let delta = AgentRemoteWuxuDeltaResponse(syncedAt: Date(), totalCount: 0)
            return (200, try AgentJSONCoding.encoder.encode(delta))
        }
        defer { StubURLProtocol.handler = nil }
        try await store.saveRemoteConfiguration(urlString: "https://old.example", token: "fixture")
        let old = Task { try await store.fetchWuxuDelta() }
        try await delay.waitUntilStarted()
        try await store.saveRemoteConfiguration(urlString: "https://new.example", token: "replacement")
        delay.release.signal()
        await #expect(throws: CancellationError.self) { try await old.value }
        #expect(try await store.fetchWuxuDelta().totalCount == 0)
    }

    @Test("Changing a remote endpoint discards its cached status even without disconnecting first")
    func replacesCachedRemoteState() async throws {
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: "ReplaceTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(), inMemoryTokenStorage: true
        )
        let receipts = Self.makeSampleReceipts(count: 5)
        StubURLProtocol.handler = { _, _ in
            let status = AgentRemoteStatusResponse(
                app: .sx, configured: true, permission: .appendOnly,
                pendingInboxCount: 4, recentReceipts: receipts, tokenMode: .split
            )
            return (200, try AgentJSONCoding.encoder.encode(status))
        }
        defer { StubURLProtocol.handler = nil }
        try await store.saveRemoteConfiguration(urlString: "https://first.example", token: "fixture")
        _ = await store.loadStatus()
        await store.acknowledgeAttentionReceipts()
        let previous = await store.cachedStatus()
        #expect(previous.recentReceipts.count == 5 && previous.pendingInboxCount == 4)
        await store.acknowledgeAttentionReceipts(through: .distantPast)
        #expect(await store.cachedStatus().attentionAcknowledgedAt == previous.attentionAcknowledgedAt)
        try await store.saveRemoteConfiguration(urlString: "https://second.example", token: "replacement")
        let current = await store.cachedStatus()
        #expect(current.recentReceipts.isEmpty && current.pendingInboxCount == 0)
        #expect(current.tokenMode == .legacy && current.attentionAcknowledgedAt == nil)
        #expect(previous.policy == current.policy)
    }

    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    @Test("Validates remote URLs and rejects insecure non-localhost HTTP endpoints")
    func validatesRemoteURLs() async {
        let session = self.makeStubSession()
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: session,
            inMemoryTokenStorage: true
        )

        await #expect(throws: AgentExchangeError.self) {
            try await store.saveRemoteConfiguration(urlString: "http://example.com", token: "abc")
        }
        #expect(throws: AgentExchangeError.self) {
            _ = try AgentExchangeStore.normalizedRemoteURL("https://user:pass@example.com")
        }
        #expect(throws: AgentExchangeError.self) {
            _ = try AgentExchangeStore.normalizedRemoteURL("https://user@example.com")
        }

        let defaultStore = AgentExchangeStore(app: .sx, inMemoryTokenStorage: true)
        let defaultConfig = await defaultStore.urlSession.configuration
        #expect(defaultConfig.urlCache == nil)
        #expect(defaultConfig.httpCookieStorage == nil)
        #expect(defaultConfig.httpShouldSetCookies == false)

        let stripped = try? AgentExchangeStore.normalizedRemoteURL("https://my.workers.dev/mcp/")
        #expect(stripped?.absoluteString == "https://my.workers.dev")
    }

    @Test("Tests connection, uploads snapshots, processes remote inbox, and acknowledges receipts")
    func remoteSyncEndToEndWithStub() async throws {
        let session = self.makeStubSession()
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: session,
            inMemoryTokenStorage: true
        )

        final class ServerState: @unchecked Sendable {
            var uploadedCatalog = false
            var ackedIds: [String] = []
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { req, body in
            #expect(req.cachePolicy == .reloadIgnoringLocalCacheData)
            #expect(req.httpShouldHandleCookies == false)
            let path = req.url?.path ?? ""
            let auth = req.value(forHTTPHeaderField: "Authorization")

            if path == "/health" {
                let data = Data(#"{"status":"ok","schemaVersion":"chaox-agent/v1","mode":"cloudflare-d1"}"#.utf8)
                return (200, data)
            }

            guard auth == "Bearer test-secret" else {
                return (401, Data(#"{"error":"Unauthorized"}"#.utf8))
            }

            if path == "/sync/sx/status" {
                let status = AgentRemoteStatusResponse(
                    schemaVersion: AgentProtocolConstants.schemaVersion,
                    app: .sx,
                    configured: true,
                    permission: .appendOnly,
                    lastSyncAt: Date(),
                    pendingInboxCount: 1,
                    recentReceipts: []
                )
                return (200, try AgentJSONCoding.encoder.encode(status))
            }

            if path == "/sync/sx/inbox" {
                let env = AgentInboxEnvelope(
                    requestId: "rem-1",
                    app: .sx,
                    operation: "record_expense",
                    createdAt: Date(),
                    payload: ["amount": .double(39.9), "projectName": .string("Daily Meals")]
                )
                let inbox = AgentRemoteInboxResponse(
                    schemaVersion: AgentProtocolConstants.schemaVersion,
                    app: .sx,
                    permission: .appendOnly,
                    envelopes: [env]
                )
                return (200, try AgentJSONCoding.encoder.encode(inbox))
            }

            if path == "/sync/sx/ack", let body {
                let ack = try AgentJSONCoding.decoder.decode(AgentRemoteAckRequest.self, from: body)
                serverState.ackedIds = ack.receipts.map(\.requestId)
                return (200, Data(#"{"ackedCount":1}"#.utf8))
            }

            if path == "/sync/sx/snapshot", let body {
                let json = try JSONSerialization.jsonObject(with: body) as? [String: Any]
                serverState.uploadedCatalog = json?["catalog"] != nil
                return (200, Data(#"{"schemaVersion":"chaox-agent/v1","app":"sx"}"#.utf8))
            }

            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        await #expect(throws: AgentExchangeError.self) {
            try await store.testRemoteConnection(urlString: "https://chaox.workers.dev", token: "bad")
        }

        try await store.testRemoteConnection(urlString: "https://chaox.workers.dev/mcp", token: "test-secret")
        try await store.saveRemoteConfiguration(urlString: "https://chaox.workers.dev/mcp", token: "test-secret")

        let meta = AgentAppMetadata(
            app: .sx,
            bundleId: "ai.chaox.sx",
            appVersion: "1.0",
            capabilities: ["catalog", "summary", "record_expense"]
        )

        let runResult = try await store.processInbox { envelope in
            .applied(recordId: "55", stableId: "sx:55", summary: envelope.requestId)
        }
        #expect(runResult.appliedCount == 1)
        #expect(serverState.ackedIds == ["rem-1"])

        try await store.publishSnapshot(
            metadata: meta,
            catalog: ["summaryCurrency": "CNY"],
            summary: ["total": 39.9]
        )
        #expect(serverState.uploadedCatalog)

        let loadedStatus = await store.loadStatus()
        #expect(loadedStatus.isConfigured)
        #expect(loadedStatus.remoteEndpointURL == "https://chaox.workers.dev")
        #expect(loadedStatus.pendingInboxCount == 1)

        let cachedStatus = await store.cachedStatus()
        #expect(cachedStatus.isConfigured)
        #expect(cachedStatus.remoteEndpointURL == "https://chaox.workers.dev")
        #expect(cachedStatus.permission == .appendOnly)
        #expect(cachedStatus.tokenMode == .legacy)
    }

    @Test("loadStatus persists split tokenMode and resets it on clearRemoteConfiguration")
    func statusPersistsSplitTokenModeAndResetsOnClear() async throws {
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )
        StubURLProtocol.handler = { req, _ in
            guard req.url?.path == "/sync/sx/status" else {
                return (200, Data(#"{"status":"ok"}"#.utf8))
            }
            let status = AgentRemoteStatusResponse(
                app: .sx,
                configured: true,
                permission: .readWrite,
                pendingInboxCount: 0,
                recentReceipts: [],
                tokenMode: .split
            )
            return (200, try AgentJSONCoding.encoder.encode(status))
        }

        try await store.saveRemoteConfiguration(urlString: "https://agent.example.com", token: "sync-only-tok")
        let loaded = await store.loadStatus()
        #expect(loaded.tokenMode == .split)
        let cached = await store.cachedStatus()
        #expect(cached.tokenMode == .split)

        await store.clearRemoteConfiguration()
        let cleared = await store.cachedStatus()
        #expect(!cleared.isConfigured)
        #expect(cleared.tokenMode == .legacy)
        #expect(!cleared.hasSavedMCPToken)
        #expect(await store.savedMCPToken() == nil)
    }

    @Test("testRemoteConnection verifies required mcpToken against /mcp ping and saveRemoteConfiguration enforces, preserves, or replaces it")
    func testAndPersistRequiredMCPToken() async throws {
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        final class Capture: @unchecked Sendable {
            var mcpPingAuths: [String?] = []
        }
        let capture = Capture()

        StubURLProtocol.handler = { req, _ in
            let path = req.url?.path ?? ""
            if path == "/health" {
                return (200, Data(#"{"status":"ok","schemaVersion":"chaox-agent/v1","mode":"cloudflare-d1"}"#.utf8))
            }
            if path == "/sync/sx/status" {
                let status = AgentRemoteStatusResponse(
                    app: .sx,
                    configured: true,
                    permission: .readWrite,
                    tokenMode: .split
                )
                return (200, try AgentJSONCoding.encoder.encode(status))
            }
            if path == "/mcp" {
                let auth = req.value(forHTTPHeaderField: "Authorization")
                capture.mcpPingAuths.append(auth)
                if auth == "Bearer mcp-good-token" {
                    return (200, Data(#"{"jsonrpc":"2.0","id":1,"result":{}}"#.utf8))
                }
                return (403, Data(#"{"error":"Forbidden"}"#.utf8))
            }
            return (404, Data(#"{}"#.utf8))
        }

        // Missing MCP token fails when requireMCPToken is true.
        do {
            try await store.testRemoteConnection(
                urlString: "https://agent.example.com",
                token: "sync-token-123",
                mcpToken: "",
                reuseSavedToken: false,
                requireMCPToken: true
            )
            Issue.record("Expected missingMCPToken from testRemoteConnection")
        } catch let error as AgentExchangeError {
            guard case .missingMCPToken = error else {
                Issue.record("Unexpected AgentExchangeError: \(error)")
                return
            }
        }

        do {
            try await store.saveRemoteConfiguration(
                urlString: "https://agent.example.com",
                token: "sync-token-123",
                mcpToken: "",
                reuseSavedToken: false,
                requireMCPToken: true
            )
            Issue.record("Expected missingMCPToken from saveRemoteConfiguration")
        } catch let error as AgentExchangeError {
            guard case .missingMCPToken = error else {
                Issue.record("Unexpected AgentExchangeError: \(error)")
                return
            }
        }

        // reuseSavedToken still requires MCP token when none is saved yet.
        do {
            try await store.testRemoteConnection(
                urlString: "https://agent.example.com",
                token: "sync-token-123",
                mcpToken: "",
                reuseSavedToken: true,
                requireMCPToken: true
            )
            Issue.record("Expected missingMCPToken when reusing without saved MCP token")
        } catch let error as AgentExchangeError {
            guard case .missingMCPToken = error else {
                Issue.record("Unexpected AgentExchangeError: \(error)")
                return
            }
        }

        // Swapped/invalid MCP token fails fast with clear error.
        await #expect(throws: AgentExchangeError.self) {
            try await store.testRemoteConnection(
                urlString: "https://agent.example.com",
                token: "sync-token-123",
                mcpToken: "sync-token-123",
                reuseSavedToken: false,
                requireMCPToken: true
            )
        }

        try await store.testRemoteConnection(
            urlString: "https://agent.example.com",
            token: "sync-token-123",
            mcpToken: "mcp-good-token",
            reuseSavedToken: false,
            requireMCPToken: true
        )
        #expect(capture.mcpPingAuths.last == "Bearer mcp-good-token")

        try await store.saveRemoteConfiguration(
            urlString: "https://agent.example.com",
            token: "sync-token-123",
            mcpToken: "mcp-good-token",
            requireMCPToken: true
        )
        #expect(await store.hasSavedMCPToken())
        #expect(await store.savedMCPToken() == "mcp-good-token")
        #expect(await store.cachedStatus().hasSavedMCPToken)

        // Blank inputs during reuseSavedToken verify and preserve existing saved keys.
        try await store.testRemoteConnection(
            urlString: "https://agent.example.com",
            token: "",
            mcpToken: "",
            reuseSavedToken: true,
            requireMCPToken: true
        )
        #expect(capture.mcpPingAuths.last == "Bearer mcp-good-token")

        try await store.saveRemoteConfiguration(
            urlString: "https://agent.example.com",
            token: "",
            mcpToken: "",
            reuseSavedToken: true,
            requireMCPToken: true
        )
        #expect(await store.savedMCPToken() == "mcp-good-token")

        await store.clearRemoteConfiguration()
        #expect(await store.savedMCPToken() == nil)
        #expect(!(await store.cachedStatus().hasSavedMCPToken))
    }

    @Test("cachedStatus returns offline configuration without network calls")
    func cachedStatusWithoutNetwork() async throws {
        StubURLProtocol.handler = { _, _ in
            Issue.record("cachedStatus should never hit the network")
            throw AgentExchangeError.remoteRequestFailed(statusCode: 500, message: "unexpected")
        }

        let store = AgentExchangeStore(
            app: .bx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )
        let unconfigured = await store.cachedStatus()
        #expect(!unconfigured.isConfigured)
        #expect(unconfigured.permission == .disabled)
        #expect(unconfigured.remoteEndpointURL == nil)

        try await store.saveRemoteConfiguration(
            urlString: "https://chaox.workers.dev/mcp/",
            token: "tok-12345678",
            defaultPermission: .readWrite
        )
        let configured = await store.cachedStatus()
        #expect(configured.isConfigured)
        #expect(configured.permission == .readWrite)
        #expect(configured.remoteEndpointURL == "https://chaox.workers.dev")
    }

    @Test("AgentEndpointParser extracts URL and token across single values, snippets, and JSON")
    func endpointParserHandlesCommonPasteFormats() {
        let plainURL = AgentEndpointParser.parse("https://worker.example.workers.dev/mcp/")
        #expect(plainURL.url == "https://worker.example.workers.dev")
        #expect(plainURL.token == nil)

        let plainToken = AgentEndpointParser.parse("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        #expect(plainToken.url == nil)
        #expect(plainToken.token == "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")

        let bearerOnly = AgentEndpointParser.parse("Authorization: Bearer short-dev-token-99")
        #expect(bearerOnly.url == nil)
        #expect(bearerOnly.token == "short-dev-token-99")

        let multiLine = AgentEndpointParser.parse("""
        Endpoint URL: https://chaox-agent.user.workers.dev
        Bearer Token: abcdef0123456789abcdef0123456789
        """)
        #expect(multiLine.url == "https://chaox-agent.user.workers.dev")
        #expect(multiLine.token == "abcdef0123456789abcdef0123456789")

        let jsonSnippet = AgentEndpointParser.parse("""
        {
          "mcpServers": {
            "chaox-agent": {
              "url": "https://chaox.workers.dev/mcp",
              "headers": {
                "Authorization": "Bearer json_token_0123456789abcdef"
              }
            }
          }
        }
        """)
        #expect(jsonSnippet.url == "https://chaox.workers.dev")
        #expect(jsonSnippet.token == "json_token_0123456789abcdef")

        #expect(AgentEndpointParser.displayHost(for: "http://localhost:8787/mcp") == "localhost:8787")
        #expect(AgentEndpointParser.displayHost(for: "https://chaox.workers.dev/mcp") == "chaox.workers.dev")
        #expect(AgentEndpointParser.mcpEndpointString(for: "https://chaox.workers.dev/") == "https://chaox.workers.dev/mcp")
    }

    @Test("Rejects writes in readOnly, skips network in disabled, and clears legacy keys on disconnect")
    func enforcesPermissionsAndClearsLegacyKeys() async throws {
        let suiteName = "RemoteTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.set(Data([1, 2, 3]), forKey: "chaox.agent.bx.folderBookmark")
        defaults.set("CHAOX-Agent", forKey: "chaox.agent.bx.folderName")
        defaults.set("folder", forKey: "chaox.agent.bx.transportMode")

        let session = self.makeStubSession()
        let store = AgentExchangeStore(
            app: .bx,
            defaultsSuiteName: suiteName,
            urlSession: session,
            inMemoryTokenStorage: true
        )

        final class ServerState: @unchecked Sendable {
            var requestCount = 0
            var ackedReceipts: [AgentReceipt] = []
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { req, body in
            serverState.requestCount += 1
            let path = req.url?.path ?? ""
            if path == "/sync/bx/inbox" {
                let env = AgentInboxEnvelope(
                    requestId: "ro-1",
                    app: .bx,
                    operation: "record_food",
                    createdAt: Date(),
                    payload: ["name": .string("Salad")]
                )
                let inbox = AgentRemoteInboxResponse(
                    schemaVersion: AgentProtocolConstants.schemaVersion,
                    app: .bx,
                    permission: .readOnly,
                    envelopes: [env]
                )
                return (200, try AgentJSONCoding.encoder.encode(inbox))
            }
            if path == "/sync/bx/ack", let body {
                let ack = try AgentJSONCoding.decoder.decode(AgentRemoteAckRequest.self, from: body)
                serverState.ackedReceipts = ack.receipts
                return (200, Data(#"{"ackedCount":1}"#.utf8))
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        try await store.saveRemoteConfiguration(
            urlString: "https://chaox.workers.dev",
            token: "secret",
            defaultPermission: .readOnly
        )
        #expect(defaults.object(forKey: "chaox.agent.bx.folderBookmark") == nil)
        #expect(defaults.object(forKey: "chaox.agent.bx.folderName") == nil)
        #expect(defaults.object(forKey: "chaox.agent.bx.transportMode") == nil)

        let readOnlyRun = try await store.processInbox { _ in
            Issue.record("Handler should not run in readOnly mode")
            return .failed(errorCode: "unexpected", message: "unexpected")
        }
        #expect(readOnlyRun.rejectedCount == 1)
        #expect(readOnlyRun.receipts.first?.errorCode == "permission_denied")
        #expect(serverState.ackedReceipts.first?.status == .rejected)
        #expect(serverState.ackedReceipts.first?.errorCode == "permission_denied")

        await store.setPermission(.disabled)
        let beforeDisabledCalls = serverState.requestCount
        let disabledRun = try await store.processInbox { _ in
            Issue.record("Handler should not run when disabled")
            return .failed(errorCode: "unexpected", message: "unexpected")
        }
        #expect(disabledRun.processedCount == 0)
        #expect(serverState.requestCount == beforeDisabledCalls)

        // Re-seed legacy keys before clearing to ensure clearRemoteConfiguration scrubs them too.
        defaults.set(Data([9]), forKey: "chaox.agent.bx.folderBookmark")
        defaults.set("Legacy", forKey: "chaox.agent.bx.folderName")
        defaults.set("folder", forKey: "chaox.agent.bx.transportMode")

        await store.clearRemoteConfiguration()
        let clearedStatus = await store.loadStatus()
        #expect(!clearedStatus.isConfigured)
        #expect(clearedStatus.permission == .disabled)
        #expect(await !store.hasSavedRemoteToken())
        #expect(await store.savedRemoteURLString() == nil)
        #expect(defaults.object(forKey: "chaox.agent.bx.folderBookmark") == nil)
        #expect(defaults.object(forKey: "chaox.agent.bx.folderName") == nil)
        #expect(defaults.object(forKey: "chaox.agent.bx.transportMode") == nil)
    }

    @Test("AgentPermissionPolicy enforces granular operations, delete opt-in, domain scopes, and wipe")
    func granularPolicyAndCloudWipe() async throws {
        let suiteName = "PolicyTests.\(UUID().uuidString)"
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        var rwPreset = AgentPermissionPolicy.preset(for: .readWrite, app: .sx, consentAcknowledged: true)
        #expect(rwPreset.allowRead)
        #expect(rwPreset.allowCreate)
        #expect(rwPreset.allowUpdate)
        #expect(!rwPreset.allowDelete)
        #expect(rwPreset.allows(operation: "update_expense", app: .sx))
        #expect(!rwPreset.allows(operation: "delete_expense", app: .sx))
        #expect(rwPreset.derivedTier == .readWrite)

        rwPreset.allowedDomains = ["expenses", "projects"]
        #expect(!rwPreset.allows(operation: "record_income", app: .sx))
        #expect(rwPreset.allows(operation: "create_project", app: .sx))
        #expect(!AgentAppID.sx.defaultDomains.contains("credentials"))
        #expect(!rwPreset.allows(operation: "create_credential", app: .sx))
        #expect(!rwPreset.allows(operation: "link_credential", app: .sx))

        var optedInCredentials = rwPreset
        optedInCredentials.allowedDomains.append("credentials")
        #expect(optedInCredentials.allows(operation: "create_credential", app: .sx))
        #expect(optedInCredentials.allows(operation: "update_credential_link", app: .sx))
        #expect(!optedInCredentials.allows(operation: "delete_credential", app: .sx))
        #expect(!optedInCredentials.allows(operation: "unlink_credential", app: .sx))

        final class ServerState: @unchecked Sendable {
            var deleteCalled = false
            var uploadedPolicyDelete = true
            var uploadedNullTagsDataset = false
            var ackedStatuses: [AgentReceiptStatus] = []
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { req, body in
            #expect(req.cachePolicy == .reloadIgnoringLocalCacheData)
            #expect(req.httpShouldHandleCookies == false)
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? "GET"

            if path == "/sync/sx/snapshot", method == "PUT", let body {
                let rawString = String(data: body, encoding: .utf8) ?? ""
                #expect(!rawString.contains("\n  "))
                let json = try JSONSerialization.jsonObject(with: body) as? [String: Any]
                if let policyObj = json?["policy"] as? [String: Any] {
                    serverState.uploadedPolicyDelete = (policyObj["allowDelete"] as? Bool) ?? true
                }
                if let datasets = json?["datasets"] as? [String: Any] {
                    serverState.uploadedNullTagsDataset = datasets["tags"] is NSNull
                }
                return (200, Data(#"{"schemaVersion":"chaox-agent/v1","app":"sx"}"#.utf8))
            }

            if path == "/sync/sx/inbox", method == "GET" {
                let env1 = AgentInboxEnvelope(
                    requestId: "del-exp-1",
                    app: .sx,
                    operation: "delete_expense",
                    createdAt: Date(),
                    payload: ["id": .int(1)]
                )
                let env2 = AgentInboxEnvelope(
                    requestId: "inc-blocked-1",
                    app: .sx,
                    operation: "record_income",
                    createdAt: Date(),
                    payload: ["amount": .double(100), "projectName": .string("Salary")]
                )
                let env3 = AgentInboxEnvelope(
                    requestId: "upd-exp-1",
                    app: .sx,
                    operation: "update_expense",
                    createdAt: Date(),
                    payload: ["id": .int(2), "amount": .double(50)]
                )
                let inbox = AgentRemoteInboxResponse(
                    app: .sx,
                    permission: .readWrite,
                    envelopes: [env1, env2, env3]
                )
                return (200, try AgentJSONCoding.encoder.encode(inbox))
            }

            if path == "/sync/sx/ack", method == "POST", let body {
                let ack = try AgentJSONCoding.decoder.decode(AgentRemoteAckRequest.self, from: body)
                serverState.ackedStatuses = ack.receipts.map(\.status)
                return (200, Data(#"{"ackedCount":3}"#.utf8))
            }

            if path == "/sync/sx/data", method == "DELETE" {
                serverState.deleteCalled = true
                return (200, Data(#"{"wiped":true}"#.utf8))
            }

            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        try await store.saveRemoteConfiguration(
            urlString: "https://chaox.workers.dev",
            token: "tok-1234",
            policy: rwPreset
        )
        let meta = AgentAppMetadata(app: .sx, bundleId: "ai.chaox.sx", appVersion: "1.0", capabilities: [])
        try await store.publishSnapshot(
            metadata: meta,
            catalog: ["summaryCurrency": "CNY"],
            summary: ["total": 0],
            datasets: ["tags": .null, "expenses": .array([])]
        )
        #expect(!serverState.uploadedPolicyDelete)
        #expect(serverState.uploadedNullTagsDataset)

        let run = try await store.processInbox { env in
            .applied(recordId: "2", stableId: nil, summary: env.requestId)
        }
        #expect(run.rejectedCount == 2)
        #expect(run.appliedCount == 1)
        #expect(serverState.ackedStatuses == [.rejected, .rejected, .applied])

        try await store.wipeRemoteAndClearConfiguration()
        #expect(serverState.deleteCalled)
        #expect(await !store.isConfigured())
        #expect(await store.currentPermission() == .disabled)
    }

    @Test("A failed second token write cannot pair a new app token with the old endpoint",
          arguments: [PairFailure.initial, .replacement, .rollback])
    func failedPairSavePreservesPreviousConfiguration(failure: PairFailure) async throws {
        struct FailingStorage: AgentTokenStorage {
            let storage = InMemoryTokenStorage()
            let failure: PairFailure
            func readToken(account: String) -> String? { self.storage.readToken(account: account) }
            func saveToken(_ token: String, account: String) throws {
                if token == "unwritable" { throw URLError(.cannotWriteToFile) }
                if self.failure == .rollback, self.readToken(account: account) == "second-app" {
                    throw URLError(.cannotWriteToFile)
                }
                try self.storage.saveToken(token, account: account)
            }
            func deleteToken(account: String) {
                // A locked store may reject cleanup as well as the rollback.
                if self.failure != .rollback { self.storage.deleteToken(account: account) }
            }
        }

        let suite = "PairSaveTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = AgentExchangeStore(
            app: .sx, defaultsSuiteName: suite, urlSession: self.makeStubSession(),
            tokenStorage: FailingStorage(failure: failure)
        )
        let configured = failure != .initial
        if configured {
            try await store.saveRemoteConfiguration(
                urlString: "https://first.example", token: "first-app", mcpToken: "first-mcp"
            )
            defaults.set(3, forKey: "chaox.agent.sx.pendingInboxCount")
        }
        let previous = await store.cachedStatus()
        await #expect(throws: URLError.self) {
            try await store.saveRemoteConfiguration(
                urlString: "https://second.example", token: "second-app", mcpToken: "unwritable"
            )
        }
        if failure == .rollback {
            StubURLProtocol.handler = { _, _ in
                Issue.record("A detached connection must not make a request")
                throw URLError(.badURL)
            }
            defer { StubURLProtocol.handler = nil }
            let detached = await store.loadStatus()
            #expect(!detached.isConfigured && detached.remoteEndpointURL == nil)
            #expect(detached.pendingInboxCount == 0 && detached.recentReceipts.isEmpty)
            #expect(detached.policy == previous.policy)
            #expect(await store.savedMCPToken() == "first-mcp")
            return
        }
        #expect(await store.savedRemoteToken() == (configured ? "first-app" : nil))
        #expect(await store.savedMCPToken() == (configured ? "first-mcp" : nil))
        #expect(await store.cachedStatus() == previous)
    }

    enum PairFailure: Sendable { case initial, replacement, rollback }

    @Test("Reuses saved token for connection tests and URL updates without rewriting storage")
    func reusesSavedTokenForTestAndSave() async throws {
        final class SpyTokenStorage: AgentTokenStorage, @unchecked Sendable {
            private let lock = NSLock()
            private var tokens: [String: String] = [:]
            private var reads = 0
            var syncTokenReads: Int { self.lock.withLock { self.reads } }
            var saveCallCount = 0

            func readToken(account: String) -> String? {
                self.lock.withLock {
                    if account.hasSuffix(".remoteToken") { self.reads += 1 }
                    return self.tokens[account]
                }
            }

            func saveToken(_ token: String, account: String) throws {
                self.lock.withLock {
                    self.saveCallCount += 1
                    self.tokens[account] = token
                }
            }

            func deleteToken(account: String) {
                self.lock.withLock {
                    _ = self.tokens.removeValue(forKey: account)
                }
            }
        }

        let suiteName = "TokenReuseTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        let spyStorage = SpyTokenStorage()
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            tokenStorage: spyStorage
        )

        #expect(await store.savedRemoteToken() == nil)

        await #expect(throws: AgentExchangeError.self) {
            try await store.testRemoteConnection(
                urlString: "https://chaox.workers.dev",
                token: "",
                reuseSavedToken: true
            )
        }
        await #expect(throws: AgentExchangeError.self) {
            try await store.saveRemoteConfiguration(
                urlString: "https://chaox.workers.dev",
                token: "   ",
                reuseSavedToken: true
            )
        }

        final class ServerState: @unchecked Sendable {
            var observedHosts: [String] = []
            var observedAuths: [String?] = []
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { req, _ in
            let path = req.url?.path ?? ""
            if path == "/health" {
                return (200, Data(#"{"status":"ok","schemaVersion":"chaox-agent/v1"}"#.utf8))
            }
            if path == "/sync/sx/status" {
                serverState.observedHosts.append(req.url?.host ?? "")
                serverState.observedAuths.append(req.value(forHTTPHeaderField: "Authorization"))
                let status = AgentRemoteStatusResponse(
                    app: .sx,
                    configured: true,
                    permission: .readWrite
                )
                return try (200, AgentJSONCoding.encoder.encode(status))
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        let customPolicy = AgentPermissionPolicy(
            allowRead: true,
            allowCreate: true,
            allowUpdate: true,
            allowDelete: false,
            allowedDomains: ["expenses", "projects"],
            consentAcknowledged: true
        )
        try await store.saveRemoteConfiguration(
            urlString: "https://old.workers.dev/mcp",
            token: "saved-secret-token",
            policy: customPolicy
        )
        #expect(await store.savedRemoteToken() == "saved-secret-token")
        #expect(spyStorage.saveCallCount == 1)

        // Default reuseSavedToken: false still rejects an empty input token even when one is saved.
        await #expect(throws: AgentExchangeError.self) {
            try await store.testRemoteConnection(urlString: "https://new.workers.dev", token: "")
        }

        // Passing an explicit new token while reuseSavedToken: true uses the new input token.
        try await store.testRemoteConnection(
            urlString: "https://new.workers.dev",
            token: "override-token",
            reuseSavedToken: true
        )
        #expect(serverState.observedAuths.last == "Bearer override-token")

        // Empty token with reuseSavedToken: true uses the saved Keychain token.
        try await store.testRemoteConnection(
            urlString: "https://new.workers.dev/mcp/",
            token: "  \n ",
            reuseSavedToken: true
        )
        #expect(serverState.observedHosts.last == "new.workers.dev")
        #expect(serverState.observedAuths.last == "Bearer saved-secret-token")

        // Verify URL-only save leaves token storage untouched, clears lastError, and preserves policy.
        defaults.set("Transient network failure", forKey: "chaox.agent.sx.lastError")
        try await store.saveRemoteConfiguration(
            urlString: "https://new.workers.dev/mcp",
            token: "",
            reuseSavedToken: true
        )
        #expect(spyStorage.saveCallCount == 1)
        #expect(await store.savedRemoteToken() == "saved-secret-token")
        #expect(await store.savedRemoteURLString() == "https://new.workers.dev")
        #expect(await store.cachedStatus().lastError == nil)
        #expect(await store.currentPolicy().allowedDomains == ["expenses", "projects"])
        #expect(await store.currentPolicy().allowUpdate)

        let initialReads = spyStorage.syncTokenReads
        let status = await store.loadStatus()
        #expect(status.isConfigured && status.lastError == nil)
        #expect(spyStorage.syncTokenReads == initialReads + 1)

        await store.clearRemoteConfiguration()
        #expect(await store.savedRemoteToken() == nil)
    }

    @Test("Persists cached pending count and up to 50 receipts and updates on inbox sync")
    func cachesReceiptsAndPendingCount() async throws {
        let suiteName = "CachedReceiptsTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        let serverReceipts = Self.makeSampleReceipts(count: 55)

        final class ServerState: @unchecked Sendable {
            var shouldFailStatus = false
            var envelopes: [AgentInboxEnvelope] = []
            var observedStatusQueries: [String?] = []
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { req, _ in
            let path = req.url?.path ?? ""
            if path == "/sync/sx/status" {
                serverState.observedStatusQueries.append(req.url?.query)
                if serverState.shouldFailStatus {
                    return (503, Data(#"{"error":"Worker unavailable"}"#.utf8))
                }
                let status = AgentRemoteStatusResponse(
                    app: .sx,
                    configured: true,
                    permission: .appendOnly,
                    lastSyncAt: Date(),
                    pendingInboxCount: 3,
                    recentReceipts: serverReceipts
                )
                return try (200, AgentJSONCoding.encoder.encode(status))
            }
            if path == "/sync/sx/inbox" {
                let inbox = AgentRemoteInboxResponse(
                    app: .sx,
                    permission: .appendOnly,
                    envelopes: serverState.envelopes
                )
                return try (200, AgentJSONCoding.encoder.encode(inbox))
            }
            if path == "/sync/sx/ack" {
                return (200, Data(#"{"ackedCount":2}"#.utf8))
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        try await store.saveRemoteConfiguration(urlString: "https://chaox.workers.dev", token: "tok-123")

        // Default loadStatus requests limit=50, persists pendingInboxCount, and caps cached receipts at 50.
        let loaded = await store.loadStatus()
        #expect(serverState.observedStatusQueries.last == "limit=50")
        #expect(loaded.pendingInboxCount == 3)
        #expect(loaded.recentReceipts.count == 55)
        // req-2 (failed) and req-8 (rejected) are both counted across the full list until acknowledged.
        #expect(loaded.attentionReceiptCount == 2)
        #expect(loaded.hasAttentionIssue)

        // Explicit limits are clamped to 1...50.
        _ = await store.loadStatus(receiptLimit: 99)
        #expect(serverState.observedStatusQueries.last == "limit=50")
        _ = await store.loadStatus(receiptLimit: 0)
        #expect(serverState.observedStatusQueries.last == "limit=1")

        let cachedAfterLoad = await store.cachedStatus()
        #expect(cachedAfterLoad.pendingInboxCount == 3)
        #expect(cachedAfterLoad.recentReceipts.count == 50)
        #expect(cachedAfterLoad.recentReceipts.map(\.requestId) == (1 ... 50).map { "req-\($0)" })
        #expect(cachedAfterLoad.attentionReceiptCount == 2)
        #expect(cachedAfterLoad.hasAttentionIssue)

        // Even if raw defaults hold more than 50 receipts, cachedStatus caps reads at 50.
        let oversizedCache = try AgentJSONCoding.compactEncoder.encode(serverReceipts)
        defaults.set(oversizedCache, forKey: "chaox.agent.sx.recentReceipts")
        #expect(await store.cachedStatus().recentReceipts.count == 50)

        // Offline/error status preserves cached pendingInboxCount and recentReceipts while surfacing lastError.
        serverState.shouldFailStatus = true
        let offlineStatus = await store.loadStatus()
        #expect(offlineStatus.lastError != nil)
        #expect(offlineStatus.pendingInboxCount == 3)
        #expect(offlineStatus.recentReceipts.count == 50)
        #expect(offlineStatus.hasAttentionIssue)

        // Processing inbox clears pendingInboxCount and prepends new receipts newest-first (capped at 50).
        serverState.shouldFailStatus = false
        serverState.envelopes = [
            AgentInboxEnvelope(
                requestId: "new-1",
                app: .sx,
                operation: "record_expense",
                payload: ["amount": .double(10)]
            ),
            AgentInboxEnvelope(
                requestId: "new-2",
                app: .sx,
                operation: "record_expense",
                payload: ["amount": .double(20)]
            )
        ]
        let runResult = try await store.processInbox { env in
            if env.requestId == "new-2" {
                return .rejected(errorCode: "missing_project", message: "Project not found")
            }
            return .applied(recordId: "99", stableId: "sx:99", summary: env.requestId)
        }
        #expect(runResult.appliedCount == 1)
        #expect(runResult.rejectedCount == 1)

        let cachedAfterInbox = await store.cachedStatus()
        #expect(cachedAfterInbox.pendingInboxCount == 0)
        #expect(cachedAfterInbox.recentReceipts.count == 50)
        #expect(cachedAfterInbox.recentReceipts.first?.requestId == "new-2")
        #expect(cachedAfterInbox.recentReceipts.dropFirst().first?.requestId == "new-1")
        #expect(cachedAfterInbox.recentReceipts.last?.requestId == "req-48")
        // Full list has new-2 (rejected), req-2 (failed), and req-8 (rejected).
        #expect(cachedAfterInbox.attentionReceiptCount == 3)
        #expect(cachedAfterInbox.hasAttentionIssue)

        // Acknowledging clears existing attention counts while preserving receipt rows; a newer failure re-triggers it.
        await store.acknowledgeAttentionReceipts()
        let acknowledged = await store.cachedStatus()
        #expect(acknowledged.attentionReceiptCount == 0)
        #expect(!acknowledged.hasAttentionIssue)
        #expect(acknowledged.recentReceipts.count == 50)

        // Empty inbox run still clears pendingInboxCount without dropping cached receipts or resetting acknowledgement.
        serverState.envelopes = []
        _ = try await store.processInbox { _ in
            Issue.record("No envelopes expected")
            return .failed(errorCode: "unexpected", message: "unexpected")
        }
        let cachedAfterEmptyInbox = await store.cachedStatus()
        #expect(cachedAfterEmptyInbox.pendingInboxCount == 0)
        #expect(cachedAfterEmptyInbox.recentReceipts.count == 50)
        #expect(cachedAfterEmptyInbox.attentionReceiptCount == 0)

        // Clearing configuration wipes cached pending count, receipts, and acknowledgement timestamp.
        await store.clearRemoteConfiguration()
        #expect(defaults.object(forKey: "chaox.agent.sx.pendingInboxCount") == nil)
        #expect(defaults.object(forKey: "chaox.agent.sx.recentReceipts") == nil)
        #expect(defaults.object(forKey: "chaox.agent.sx.attentionAcknowledgedAt") == nil)
        let cleared = await store.cachedStatus()
        #expect(cleared.pendingInboxCount == 0)
        #expect(cleared.recentReceipts.isEmpty)
        #expect(cleared.attentionReceiptCount == 0)
        #expect(!cleared.hasAttentionIssue)
    }

    @Test("SX can read an old sync failure at launch before the new exchange completes")
    func foregroundRecoveryReplacesTheCachedFailure() async throws {
        let suite = "ForegroundRecovery.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        let tokens = InMemoryTokenStorage()
        defer {
            StubURLProtocol.handler = nil
            defaults.removePersistentDomain(forName: suite)
        }
        func makeStore() -> AgentExchangeStore {
            AgentExchangeStore(app: .sx, defaultsSuiteName: suite, urlSession: self.makeStubSession(), tokenStorage: tokens)
        }
        let previous = makeStore()
        try await previous.saveRemoteConfiguration(urlString: "https://agent.example.org", token: "fixture")
        let meta = AgentAppMetadata(app: .sx, bundleId: "ai.chaox.sx", appVersion: "1.0", capabilities: [])
        StubURLProtocol.handler = { _, _ in throw URLError(.notConnectedToInternet) }
        await #expect(throws: Error.self) {
            try await previous.publishSnapshot(metadata: meta, catalog: ["a": 1], summary: ["b": 2])
        }
        let priorError = try #require(await previous.cachedStatus().lastError)
        let relaunched = makeStore()
        #expect(await relaunched.cachedStatus().lastError == priorError)

        StubURLProtocol.handler = { request, _ in
            if request.url?.path == "/sync/sx/inbox" {
                let inbox = AgentRemoteInboxResponse(app: .sx, permission: .appendOnly, envelopes: [])
                return try (200, AgentJSONCoding.encoder.encode(inbox))
            }
            return (503, Data(#"{"error":"Snapshot unavailable"}"#.utf8))
        }
        _ = try await relaunched.processInbox { _ in
            Issue.record("Unexpected envelope")
            return .failed(errorCode: "unexpected", message: "Unexpected envelope")
        }
        #expect(await relaunched.cachedStatus().lastError == nil)
        await #expect(throws: AgentExchangeError.self) {
            try await relaunched.publishSnapshot(metadata: meta, catalog: ["a": 1], summary: ["b": 2])
        }
        let freshError = try #require(await relaunched.cachedStatus().lastError)
        #expect(freshError.contains("Snapshot unavailable"))

        StubURLProtocol.handler = { _, _ in (200, Data("{}".utf8)) }
        try await relaunched.publishSnapshot(metadata: meta, catalog: ["a": 1], summary: ["b": 2])
        #expect(await makeStore().cachedStatus().lastError == nil)
    }

    @Test("Task and URL cancellation errors never overwrite or pollute lastError")
    func cancellationDoesNotPolluteLastError() async throws {
        let suiteName = "CancellationTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        let store = AgentExchangeStore(
            app: .sx,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        final class ServerState: @unchecked Sendable {
            var nextError: (any Error)? = URLError(.cancelled)
        }
        let serverState = ServerState()

        StubURLProtocol.handler = { _, _ in
            if let error = serverState.nextError {
                throw error
            }
            return (503, Data(#"{"error":"Service unavailable"}"#.utf8))
        }

        try await store.saveRemoteConfiguration(urlString: "https://chaox.workers.dev", token: "tok-123")
        let meta = AgentAppMetadata(app: .sx, bundleId: "ai.chaox.sx", appVersion: "1.0", capabilities: [])

        // Verify URLError(.cancelled) leaves clean lastError as nil across all 3 paths.
        serverState.nextError = URLError(.cancelled)
        let cancelledStatus = await store.loadStatus()
        #expect(cancelledStatus.lastError == nil)

        await #expect(throws: Error.self) {
            try await store.publishSnapshot(metadata: meta, catalog: ["k": "v"], summary: ["k": "v"])
        }
        #expect(await store.cachedStatus().lastError == nil)

        await #expect(throws: Error.self) {
            try await store.processInbox { _ in
                .failed(errorCode: "unexpected", message: "unexpected")
            }
        }
        #expect(await store.cachedStatus().lastError == nil)

        // Verify a cancelled Swift Task also leaves lastError untouched, even when preserving an existing error.
        defaults.set("Prior sync error", forKey: "chaox.agent.sx.lastError")
        let cancelledTask = Task {
            let status = await store.loadStatus()
            #expect(status.lastError == "Prior sync error")
            do {
                try await store.publishSnapshot(metadata: meta, catalog: ["k": "v"], summary: ["k": "v"])
                Issue.record("Expected cancelled publishSnapshot to throw")
            } catch {
                // Expected cancellation error.
            }
            do {
                _ = try await store.processInbox { _ in
                    .failed(errorCode: "unexpected", message: "unexpected")
                }
                Issue.record("Expected cancelled processInbox to throw")
            } catch {
                // Expected cancellation error.
            }
        }
        cancelledTask.cancel()
        await cancelledTask.value
        #expect(await store.cachedStatus().lastError == "Prior sync error")

        // Non-cancellation failures still update lastError normally.
        serverState.nextError = nil
        await #expect(throws: AgentExchangeError.self) {
            try await store.publishSnapshot(metadata: meta, catalog: ["k": "v"], summary: ["k": "v"])
        }
        let persistedError = try #require(await store.cachedStatus().lastError)
        #expect(persistedError.contains("Service unavailable"))
    }

    @Test("Enforces CSTEIX default domains, opt-in places exclusion, and Wuxu policy rules")
    func csteixPolicyRulesAndDefaultDomains() {
        #expect(AgentAppID.csteix.defaultDomains == ["wuxu", "dwell", "meditation", "marks"])
        #expect(!AgentAppID.csteix.defaultDomains.contains("places"))

        #expect(AgentPermissionTier.appendOnly.allows(operation: "create_wuxu"))
        #expect(!AgentPermissionTier.appendOnly.allows(operation: "update_wuxu"))
        #expect(!AgentPermissionTier.appendOnly.allows(operation: "delete_wuxu"))

        var rwPolicy = AgentPermissionPolicy.preset(for: .readWrite, app: .csteix, consentAcknowledged: true)
        #expect(rwPolicy.allowedDomains == ["wuxu", "dwell", "meditation", "marks"])
        #expect(rwPolicy.allows(operation: "create_wuxu", app: .csteix))
        #expect(rwPolicy.allows(operation: "update_wuxu", app: .csteix))
        #expect(rwPolicy.allows(operation: "restore_wuxu", app: .csteix))
        #expect(!rwPolicy.allows(operation: "delete_wuxu", app: .csteix))

        // Read-only CSTEIX domains never permit mutation operations.
        #expect(!rwPolicy.allows(operation: "delete_dwell", app: .csteix))
        #expect(!rwPolicy.allows(operation: "update_meditation", app: .csteix))
        #expect(!rwPolicy.allows(operation: "create_mark", app: .csteix))

        // Opting into allowDelete enables delete_wuxu.
        rwPolicy.allowDelete = true
        #expect(rwPolicy.allows(operation: "delete_wuxu", app: .csteix))

        // Turning off the 'wuxu' domain blocks all Wuxu operations.
        rwPolicy.allowedDomains = ["dwell", "meditation", "marks"]
        #expect(!rwPolicy.allows(operation: "create_wuxu", app: .csteix))
        #expect(!rwPolicy.allows(operation: "update_wuxu", app: .csteix))
        #expect(!rwPolicy.allows(operation: "delete_wuxu", app: .csteix))
        #expect(!rwPolicy.allows(operation: "restore_wuxu", app: .csteix))
    }

    @Test("fetchWuxuDelta builds sync/csteix/wuxu query URLs and decodes active and soft-deleted articles")
    func fetchWuxuDeltaDecodesArticlesAndQueryParams() async throws {
        let suiteName = "CsteixWuxuTests.\(UUID().uuidString)"
        let store = AgentExchangeStore(
            app: .csteix,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        // Unconfigured store throws AgentExchangeError.notConfigured.
        await #expect(throws: AgentExchangeError.self) {
            _ = try await store.fetchWuxuDelta()
        }

        final class CapturedRequests: @unchecked Sendable {
            var pathsAndQueries: [String] = []
            var authHeaders: [String?] = []
        }
        let captured = CapturedRequests()

        StubURLProtocol.handler = { req, _ in
            let url = try #require(req.url)
            let pathWithQuery = if let query = url.query {
                "\(url.path)?\(query)"
            } else {
                url.path
            }
            captured.pathsAndQueries.append(pathWithQuery)
            captured.authHeaders.append(req.value(forHTTPHeaderField: "Authorization"))

            let json = """
            {
              "schemaVersion": "chaox-agent/v1",
              "app": "csteix",
              "syncedAt": "2026-11-22T06:00:00.250Z",
              "totalCount": 1,
              "articles": [
                {
                  "id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                  "slug": "bare-treetops",
                  "title": "Bare Treetops",
                  "titleEn": "Bare Treetops EN",
                  "dimensions": ["existence"],
                  "writtenAt": "2026-11-21T11:42:00.000Z",
                  "timezone": "Asia/Shanghai",
                  "bodyZh": "Opening paragraph.",
                  "bodyEn": "Opening paragraph EN.",
                  "rawNotes": "Raw note line.",
                  "revision": 2,
                  "deletedAt": null,
                  "createdAt": "2026-11-21T11:42:00.000Z",
                  "updatedAt": "2026-11-22T05:30:00.500Z"
                },
                {
                  "id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                  "slug": "retired-draft",
                  "title": "Retired Draft",
                  "titleEn": null,
                  "dimensions": ["chaos", "ix"],
                  "writtenAt": "2026-11-20T05:36:00Z",
                  "timezone": "Asia/Shanghai",
                  "bodyZh": "Old body.",
                  "bodyEn": null,
                  "rawNotes": null,
                  "revision": 3,
                  "deletedAt": "2026-11-22T05:45:00.000Z",
                  "createdAt": "2026-11-20T05:36:00Z",
                  "updatedAt": "2026-11-22T05:45:00.000Z"
                }
              ]
            }
            """
            return (200, Data(json.utf8))
        }

        try await store.saveRemoteConfiguration(
            urlString: "https://chaox.workers.dev/mcp/",
            token: "csteix-secret-token"
        )

        // Full delta sync (since == nil, includeDeleted == true).
        let fullResponse = try await store.fetchWuxuDelta()
        #expect(fullResponse.schemaVersion == AgentProtocolConstants.schemaVersion)
        #expect(fullResponse.app == .csteix)
        #expect(fullResponse.totalCount == 1)
        #expect(fullResponse.articles.count == 2)
        #expect(fullResponse.articles[0].slug == "bare-treetops")
        #expect(fullResponse.articles[0].titleEn == "Bare Treetops EN")
        #expect(fullResponse.articles[0].dimensions == ["existence"])
        #expect(fullResponse.articles[0].rawNotes == "Raw note line.")
        #expect(fullResponse.articles[0].revision == 2)
        #expect(fullResponse.articles[0].deletedAt == nil)
        #expect(fullResponse.articles[1].slug == "retired-draft")
        #expect(fullResponse.articles[1].deletedAt != nil)
        #expect(captured.pathsAndQueries.last == "/sync/csteix/wuxu?includeDeleted=1")
        #expect(captured.authHeaders.last == "Bearer csteix-secret-token")

        // Incremental delta sync with explicit since cursor and includeDeleted == false.
        let cursor = Date(timeIntervalSince1970: 1_795_327_200.125)
        _ = try await store.fetchWuxuDelta(since: cursor, includeDeleted: false)
        let lastRequest = try #require(captured.pathsAndQueries.last)
        let components = try #require(URLComponents(string: "https://chaox.workers.dev\(lastRequest)"))
        #expect(components.path == "/sync/csteix/wuxu")
        let queryMap = Dictionary(
            uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") }
        )
        #expect(queryMap["includeDeleted"] == "0")
        let sentSince = try #require(queryMap["since"])
        let parsedSince = ISO8601DateFormatter()
        parsedSince.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let decodedCursor = try #require(parsedSince.date(from: sentSince))
        #expect(abs(decodedCursor.timeIntervalSince(cursor)) < 0.001)
    }

    @Test("AgentWuxuArticleDTO and delta response decode couplets, default omitted couplets to empty, and round-trip")
    func wuxuCoupletsDecodeDefaultAndRoundTrip() async throws {
        let suiteName = "CsteixWuxuCoupletsTests.\(UUID().uuidString)"
        let store = AgentExchangeStore(
            app: .csteix,
            defaultsSuiteName: suiteName,
            urlSession: self.makeStubSession(),
            inMemoryTokenStorage: true
        )

        let expectedZhOne = "\u{6DF7}\u{6C8C}\u{521D}\u{5F00}|\u{4E07}\u{8C61}\u{672A}\u{5206}"
        let expectedZhTwo = "\u{6211}\u{6C42}\u{65E0}\u{606F}|\u{65E5}\u{884C}\u{6709}\u{58F0}"

        let deltaJSON = #"""
        {
          "schemaVersion": "chaox-agent/v1",
          "app": "csteix",
          "syncedAt": "2026-11-23T10:00:00.000Z",
          "totalCount": 3,
          "articles": [
            {
              "id": "11111111-1111-1111-1111-111111111111",
              "slug": "with-couplets",
              "title": "With Couplets",
              "titleEn": "With Couplets EN",
              "dimensions": ["chaos", "ix"],
              "writtenAt": "2026-11-23T08:00:00.000Z",
              "timezone": "Asia/Shanghai",
              "bodyZh": "Body text.",
              "bodyEn": "English body.",
              "rawNotes": null,
              "revision": 1,
              "deletedAt": null,
              "createdAt": "2026-11-23T08:00:00.000Z",
              "updatedAt": "2026-11-23T08:00:00.000Z",
              "couplets": [
                {
                  "id": "c-1",
                  "dimension": "chaos",
                  "zh": "\u6DF7\u6C8C\u521D\u5F00|\u4E07\u8C61\u672A\u5206",
                  "en": "CHAOS OPENS|ALL REMAINS ONE",
                  "sourceLine": "First line of draft"
                },
                {
                  "id": "c-2",
                  "dimension": "ix",
                  "zh": "\u6211\u6C42\u65E0\u606F|\u65E5\u884C\u6709\u58F0",
                  "en": "IX NEVER HALTS|DAYS WALK WITH SOUND"
                }
              ]
            },
            {
              "id": "22222222-2222-2222-2222-222222222222",
              "slug": "legacy-omitted-couplets",
              "title": "Legacy Payload",
              "titleEn": null,
              "dimensions": ["existence"],
              "writtenAt": "2026-11-22T08:00:00Z",
              "timezone": "Asia/Shanghai",
              "bodyZh": "Legacy body.",
              "bodyEn": null,
              "rawNotes": null,
              "revision": 2,
              "deletedAt": null,
              "createdAt": "2026-11-22T08:00:00Z",
              "updatedAt": "2026-11-22T09:00:00Z"
            },
            {
              "id": "33333333-3333-3333-3333-333333333333",
              "slug": "null-couplets",
              "title": "Null Couplets",
              "titleEn": null,
              "dimensions": ["spacetime"],
              "writtenAt": "2026-11-22T10:00:00Z",
              "timezone": "Asia/Shanghai",
              "bodyZh": "Null field body.",
              "bodyEn": null,
              "rawNotes": null,
              "revision": 1,
              "deletedAt": null,
              "createdAt": "2026-11-22T10:00:00Z",
              "updatedAt": "2026-11-22T10:00:00Z",
              "couplets": null
            }
          ]
        }
        """#

        StubURLProtocol.handler = { req, _ in
            if req.url?.path == "/health" {
                return (200, Data(#"{"status":"ok","schemaVersion":"chaox-agent/v1"}"#.utf8))
            }
            if req.url?.path == "/sync/csteix/status" {
                let status = AgentRemoteStatusResponse(
                    app: .csteix,
                    configured: true,
                    permission: .readWrite
                )
                return try (200, AgentJSONCoding.encoder.encode(status))
            }
            if req.url?.path == "/sync/csteix/wuxu" {
                return (200, Data(deltaJSON.utf8))
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        try await store.saveRemoteConfiguration(
            urlString: "https://chaox.workers.dev",
            token: "csteix-couplets-token"
        )

        let delta = try await store.fetchWuxuDelta()
        #expect(delta.articles.count == 3)

        let withCouplets = delta.articles[0]
        #expect(withCouplets.couplets == [
            AgentWuxuCoupletDTO(
                id: "c-1",
                dimension: "chaos",
                zh: expectedZhOne,
                en: "CHAOS OPENS|ALL REMAINS ONE",
                sourceLine: "First line of draft"
            ),
            AgentWuxuCoupletDTO(
                id: "c-2",
                dimension: "ix",
                zh: expectedZhTwo,
                en: "IX NEVER HALTS|DAYS WALK WITH SOUND",
                sourceLine: nil
            )
        ])

        // Legacy payload omitting "couplets" and payload with null "couplets" both decode to [].
        #expect(delta.articles[1].couplets.isEmpty)
        #expect(delta.articles[2].couplets.isEmpty)

        // Direct encode/decode round-trip on both response and article DTO.
        let encodedDelta = try AgentJSONCoding.encoder.encode(delta)
        let decodedDelta = try AgentJSONCoding.decoder.decode(AgentRemoteWuxuDeltaResponse.self, from: encodedDelta)
        #expect(decodedDelta == delta)

        let now = Date(timeIntervalSince1970: 1_795_400_000.25)
        let sourceCompatibleDefaultArticle = AgentWuxuArticleDTO(
            id: "44444444-4444-4444-4444-444444444444",
            slug: "source-compat",
            title: "Source Compat",
            dimensions: ["chaos"],
            writtenAt: now,
            bodyZh: "Body",
            createdAt: now,
            updatedAt: now
        )
        #expect(sourceCompatibleDefaultArticle.couplets.isEmpty)

        let roundTrippedArticleData = try AgentJSONCoding.encoder.encode(withCouplets)
        let roundTrippedArticle = try AgentJSONCoding.decoder.decode(AgentWuxuArticleDTO.self, from: roundTrippedArticleData)
        #expect(roundTrippedArticle == withCouplets)
    }

    @Test("BX batch workout exercise operations require workouts update permission")
    func bxBatchWorkoutOperationsRequireUpdatePermission() {
        let readOnlyPolicy = AgentPermissionPolicy.preset(for: .readOnly, app: .bx, consentAcknowledged: true)
        let appendOnlyPolicy = AgentPermissionPolicy.preset(for: .appendOnly, app: .bx, consentAcknowledged: true)
        let readWritePolicy = AgentPermissionPolicy.preset(for: .readWrite, app: .bx, consentAcknowledged: true)
        var noWorkoutsPolicy = readWritePolicy
        noWorkoutsPolicy.allowedDomains = ["food", "skin", "toilet"]

        for op in ["set_workout_exercises", "record_workout_exercises"] {
            #expect(!AgentPermissionTier.readOnly.allows(operation: op))
            #expect(!AgentPermissionTier.appendOnly.allows(operation: op))
            #expect(AgentPermissionTier.readWrite.allows(operation: op))
            #expect(!readOnlyPolicy.allows(operation: op, app: .bx))
            #expect(!appendOnlyPolicy.allows(operation: op, app: .bx))
            #expect(readWritePolicy.allows(operation: op, app: .bx))
            #expect(!noWorkoutsPolicy.allows(operation: op, app: .bx))
        }
    }

    @Test("XYZ default domains and policy rules enforce books, highlights, bookmarks, and read-only recents")
    func xyzPolicyRules() {
        #expect(AgentAppID.xyz.defaultDomains == ["books", "highlights", "bookmarks", "recents"])
        #expect(AgentSetupGuide.prompt(for: .xyz).contains("XYZ"))

        let readOnly = AgentPermissionPolicy.preset(for: .readOnly, app: .xyz)
        let appendOnly = AgentPermissionPolicy.preset(for: .appendOnly, app: .xyz)
        let readWrite = AgentPermissionPolicy.preset(for: .readWrite, app: .xyz)
        var fullDelete = readWrite
        fullDelete.allowDelete = true

        #expect(!readOnly.allows(operation: "create_highlight", app: .xyz))
        #expect(appendOnly.allows(operation: "create_highlight", app: .xyz))
        #expect(appendOnly.allows(operation: "create_bookmark", app: .xyz))
        #expect(!appendOnly.allows(operation: "update_book", app: .xyz))
        #expect(!appendOnly.allows(operation: "update_highlight", app: .xyz))

        #expect(readWrite.allows(operation: "update_book", app: .xyz))
        #expect(readWrite.allows(operation: "update_highlight", app: .xyz))
        #expect(readWrite.allows(operation: "update_bookmark", app: .xyz))
        #expect(!readWrite.allows(operation: "delete_highlight", app: .xyz))
        #expect(!readWrite.allows(operation: "delete_book", app: .xyz))

        #expect(fullDelete.allows(operation: "delete_book", app: .xyz))
        #expect(fullDelete.allows(operation: "delete_highlight", app: .xyz))
        #expect(fullDelete.allows(operation: "delete_bookmark", app: .xyz))
        #expect(!fullDelete.allows(operation: "create_recent", app: .xyz))
    }

    @Test("Reconciles cached receipts from inbox and snapshot responses and dismisses issue receipts")
    func reconcilesReceiptsAndDismissesIssues() async throws {
        let session = self.makeStubSession()
        let store = AgentExchangeStore(
            app: .bx,
            defaultsSuiteName: "RemoteTests.\(UUID().uuidString)",
            urlSession: session,
            inMemoryTokenStorage: true
        )
        try await store.saveRemoteConfiguration(
            urlString: "https://agent.example.com",
            token: "sync-secret-123",
            policy: AgentPermissionPolicy.preset(for: .readWrite, app: .bx, consentAcknowledged: true)
        )

        let t1 = Date(timeIntervalSince1970: 1_800_000_100)
        let t2 = Date(timeIntervalSince1970: 1_800_000_200)
        let t3 = Date(timeIntervalSince1970: 1_800_000_300)
        let appliedReceipt = AgentReceipt(
            requestId: "bx-applied-1",
            app: .bx,
            operation: "record_food",
            status: .applied,
            processedAt: t1,
            summary: "Applied lunch"
        )
        let rejectedReceipt = AgentReceipt(
            requestId: "bx-rejected/special 1",
            app: .bx,
            operation: "reorder_workout_exercises",
            status: .rejected,
            processedAt: t2,
            errorCode: "not_found",
            errorMessage: "Workout missing"
        )
        let failedReceipt = AgentReceipt(
            requestId: "bx-failed-2",
            app: .bx,
            operation: "record_food",
            status: .failed,
            processedAt: t3,
            errorCode: "db_locked",
            errorMessage: "Locked"
        )

        final class MockState: @unchecked Sendable {
            var deleteRequests: [(method: String, path: String, query: String?)] = []
            var inboxServerReceipts: [AgentReceipt] = []
            var snapshotServerReceipts: [AgentReceipt] = []
            var deleteResponseBody = Data(#"{"deletedCount":1,"deletedRequestIds":["bx-rejected/special 1"]}"#.utf8)
        }
        let mock = MockState()
        mock.inboxServerReceipts = [failedReceipt, rejectedReceipt, appliedReceipt]
        mock.snapshotServerReceipts = [appliedReceipt]

        StubURLProtocol.handler = { req, _ in
            let method = req.httpMethod ?? "GET"
            let path = req.url?.path ?? ""
            let query = req.url?.query
            if path == "/sync/bx/status" {
                let status = AgentRemoteStatusResponse(
                    app: .bx,
                    configured: true,
                    permission: .readWrite,
                    lastSyncAt: t3,
                    pendingInboxCount: 2,
                    recentReceipts: [failedReceipt, rejectedReceipt, appliedReceipt]
                )
                return (200, try AgentJSONCoding.compactEncoder.encode(status))
            }
            if path == "/sync/bx/receipts", method == "DELETE" {
                mock.deleteRequests.append((method, path, query))
                return (200, mock.deleteResponseBody)
            }
            if path == "/sync/bx/inbox", method == "GET" {
                let response = AgentRemoteInboxResponse(
                    app: .bx,
                    permission: .readWrite,
                    envelopes: [
                        AgentInboxEnvelope(
                            requestId: "bx-new-applied",
                            app: .bx,
                            operation: "record_food",
                            createdAt: t3,
                            payload: ["name": .string("Apple")]
                        )
                    ],
                    recentReceipts: mock.inboxServerReceipts
                )
                return (200, try AgentJSONCoding.compactEncoder.encode(response))
            }
            if path == "/sync/bx/ack", method == "POST" {
                return (200, Data(#"{"ackedCount":1}"#.utf8))
            }
            if path == "/sync/bx/snapshot", method == "PUT" {
                struct SnapResponse: Encodable {
                    let schemaVersion: String
                    let recentReceipts: [AgentReceipt]
                }
                let data = try AgentJSONCoding.compactEncoder.encode(
                    SnapResponse(schemaVersion: AgentProtocolConstants.schemaVersion, recentReceipts: mock.snapshotServerReceipts)
                )
                return (200, data)
            }
            return (404, Data(#"{"error":"Not found"}"#.utf8))
        }

        // 1) Seed local cache via loadStatus (2 pending inbox items, 2 issues + 1 applied).
        let loaded = await store.loadStatus(receiptLimit: 50)
        #expect(loaded.recentReceipts.count == 3)
        #expect(loaded.pendingInboxCount == 2)
        #expect(loaded.attentionReceiptCount == 2)

        // 2) Dismiss single issue receipt with characters needing percent-encoding.
        let singleDeleted = try await store.dismissIssueReceipts(requestId: "bx-rejected/special 1")
        #expect(singleDeleted == 1)
        #expect(mock.deleteRequests.count == 1)
        #expect(mock.deleteRequests[0].query == "requestId=bx-rejected/special%201")
        let afterSingle = await store.cachedStatus()
        #expect(afterSingle.recentReceipts.map(\.requestId) == ["bx-failed-2", "bx-applied-1"])
        #expect(afterSingle.pendingInboxCount == 2)
        #expect(afterSingle.attentionReceiptCount == 1)

        // 3) Dismiss all remaining issue receipts (with minimal `{}` response body tolerated).
        mock.deleteResponseBody = Data("{}".utf8)
        let bulkDeleted = try await store.dismissIssueReceipts()
        #expect(bulkDeleted == 1)
        #expect(mock.deleteRequests.count == 2)
        #expect(mock.deleteRequests[1].query == nil)
        let afterBulk = await store.cachedStatus()
        #expect(afterBulk.recentReceipts.map(\.requestId) == ["bx-applied-1"])
        #expect(afterBulk.pendingInboxCount == 2)
        #expect(afterBulk.attentionReceiptCount == 0)
        #expect(afterBulk.attentionAcknowledgedAt != nil)

        // 4) processInbox reconciles base receipts from server inboxResponse.recentReceipts + merges new receipt.
        mock.inboxServerReceipts = [appliedReceipt]
        _ = try await store.processInbox(now: t3.addingTimeInterval(60)) { _ in
            .applied(recordId: "food-99", stableId: nil, summary: "Apple", details: nil)
        }
        let afterInbox = await store.cachedStatus()
        #expect(afterInbox.recentReceipts.map(\.requestId) == ["bx-new-applied", "bx-applied-1"])
        #expect(afterInbox.pendingInboxCount == 0)

        // 5) publishSnapshot reconciles cached receipts from PUT /sync/bx/snapshot while keeping pendingInboxCount.
        mock.snapshotServerReceipts = [appliedReceipt]
        try await store.publishSnapshot(
            metadata: AgentAppMetadata(app: .bx, bundleId: "com.lizhichao.bx", appVersion: "1.4.0", capabilities: ["summary"]),
            catalog: ["timeZoneIdentifier": "Asia/Shanghai"],
            summary: ["days": [String]()]
        )
        let afterSnapshot = await store.cachedStatus()
        #expect(afterSnapshot.recentReceipts.map(\.requestId) == ["bx-applied-1"])
        #expect(afterSnapshot.pendingInboxCount == 0)
    }

    private static func makeSampleReceipts(count: Int) -> [AgentReceipt] {
        (1 ... count).map { index in
            let receiptStatus: AgentReceiptStatus = switch index {
            case 2: .failed
            case 8: .rejected
            default: .applied
            }
            let errorCode: String? = switch index {
            case 2: "db_error"
            case 8: "invalid_currency"
            default: nil
            }
            let errorMessage: String? = switch index {
            case 2: "Disk busy"
            case 8: "Unknown currency"
            default: nil
            }
            return AgentReceipt(
                requestId: "req-\(index)",
                app: .sx,
                operation: "record_expense",
                status: receiptStatus,
                processedAt: Date(timeIntervalSince1970: Double(1000 - index)),
                summary: "Expense \(index)",
                errorCode: errorCode,
                errorMessage: errorMessage
            )
        }
    }
}
