import Foundation

public actor AgentExchangeStore {
    public let app: AgentAppID
    let defaultsSuiteName: String?
    let keyPrefix: String
    let urlSession: URLSession
    let tokenStorage: any AgentTokenStorage

    var permissionKey: String { "\(self.keyPrefix).permissionTier" }
    var policyKey: String { "\(self.keyPrefix).permissionPolicy" }
    var lastSyncKey: String { "\(self.keyPrefix).lastSyncAt" }
    var lastErrorKey: String { "\(self.keyPrefix).lastError" }
    var pendingInboxCountKey: String { "\(self.keyPrefix).pendingInboxCount" }
    var recentReceiptsKey: String { "\(self.keyPrefix).recentReceipts" }
    var remoteURLKey: String { "\(self.keyPrefix).remoteURL" }
    var remoteTokenAccount: String { "\(self.keyPrefix).remoteToken" }
    var remoteMCPTokenAccount: String { "\(self.keyPrefix).remoteMCPToken" }
    var tokenModeKey: String { "\(self.keyPrefix).tokenMode" }
    var attentionAcknowledgedAtKey: String { "\(self.keyPrefix).attentionAcknowledgedAt" }

    private var legacyFolderBookmarkKey: String { "\(self.keyPrefix).folderBookmark" }
    private var legacyFolderNameKey: String { "\(self.keyPrefix).folderName" }
    private var legacyTransportModeKey: String { "\(self.keyPrefix).transportMode" }

    private struct StatusRead {
        let task: Task<Void, Never>
        var waiters: [UUID: CheckedContinuation<AgentExchangeStatus, Never>] = [:]
    }

    private var statusReads: [Int: StatusRead] = [:]
    private var connectionRevision = 0
    private var isBusy = false
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, any Error>)] = []

    private static let maxCachedReceipts = 50

    private static let defaultNoCacheSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    public init(
        app: AgentAppID,
        defaultsSuiteName: String? = nil,
        keyPrefix: String? = nil,
        urlSession: URLSession? = nil,
        inMemoryTokenStorage: Bool = false
    ) {
        self.init(
            app: app,
            defaultsSuiteName: defaultsSuiteName,
            keyPrefix: keyPrefix,
            urlSession: urlSession ?? Self.defaultNoCacheSession,
            tokenStorage: inMemoryTokenStorage ? InMemoryTokenStorage() : KeychainTokenStorage()
        )
    }

    init(
        app: AgentAppID,
        defaultsSuiteName: String? = nil,
        keyPrefix: String? = nil,
        urlSession: URLSession? = nil,
        tokenStorage: any AgentTokenStorage
    ) {
        self.app = app
        self.defaultsSuiteName = defaultsSuiteName
        self.keyPrefix = keyPrefix ?? "chaox.agent.\(app.rawValue)"
        self.urlSession = urlSession ?? Self.defaultNoCacheSession
        self.tokenStorage = tokenStorage
    }

    func defaults() -> UserDefaults {
        if let defaultsSuiteName, let suite = UserDefaults(suiteName: defaultsSuiteName) {
            return suite
        }
        return .standard
    }

    private func acquireLock() async throws {
        try Task.checkCancellation()
        let revision = self.connectionRevision
        if self.isBusy {
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    self.waiters.append((id, continuation))
                }
            } onCancel: {
                Task { await self.cancelWaiter(id) }
            }
        } else {
            self.isBusy = true
        }
        guard !Task.isCancelled, revision == self.connectionRevision else {
            self.releaseLock()
            throw CancellationError()
        }
    }

    private func cancelWaiter(_ id: UUID) {
        guard let index = self.waiters.firstIndex(where: { $0.id == id }) else { return }
        self.waiters.remove(at: index).continuation.resume(throwing: CancellationError())
    }

    private func releaseLock() {
        // Hand ownership directly to the oldest waiter. A fresh request
        // cannot overtake it while the resumed task is waiting to run.
        if self.waiters.isEmpty {
            self.isBusy = false
        } else {
            self.waiters.removeFirst().continuation.resume()
        }
    }

    private func connectionChanged() {
        self.connectionRevision &+= 1
        for waiter in self.waiters { waiter.continuation.resume(throwing: CancellationError()) }
        self.waiters.removeAll()
        self.invalidateStatusReads()
    }

    private func checkConnection(_ revision: Int) throws {
        guard revision == self.connectionRevision else { throw CancellationError() }
        try Task.checkCancellation()
    }

    public func currentPermission() -> AgentPermissionTier {
        if let decoded = self.storedPolicy() {
            return decoded.derivedTier
        }
        let store = self.defaults()
        guard let raw = store.string(forKey: self.permissionKey),
              let tier = AgentPermissionTier(rawValue: raw)
        else {
            return .disabled
        }
        return tier
    }

    public func currentPolicy() -> AgentPermissionPolicy {
        if let stored = self.storedPolicy() {
            return stored
        }
        let legacyTier = self.legacyPermissionTier()
        return AgentPermissionPolicy.preset(
            for: legacyTier,
            app: self.app,
            consentAcknowledged: self.isRemoteConfigured()
        )
    }

    public func setPermission(_ tier: AgentPermissionTier) {
        let existing = self.storedPolicy()
        let updated = AgentPermissionPolicy.preset(
            for: tier,
            app: self.app,
            allowedDomains: existing?.allowedDomains,
            consentAcknowledged: existing?.consentAcknowledged ?? self.isRemoteConfigured(),
            updatedAt: Date()
        )
        self.setPolicy(updated)
    }

    public func setPolicy(_ policy: AgentPermissionPolicy) {
        var sanitized = policy
        if sanitized.updatedAt == nil {
            sanitized.updatedAt = Date()
        }
        let store = self.defaults()
        if let encoded = try? AgentJSONCoding.compactEncoder.encode(sanitized) {
            store.set(encoded, forKey: self.policyKey)
        }
        store.set(sanitized.derivedTier.rawValue, forKey: self.permissionKey)
        self.connectionChanged()
    }

    private func storedPolicy() -> AgentPermissionPolicy? {
        guard let data = self.defaults().data(forKey: self.policyKey) else {
            return nil
        }
        return try? AgentJSONCoding.decoder.decode(AgentPermissionPolicy.self, from: data)
    }

    private func legacyPermissionTier() -> AgentPermissionTier {
        guard let raw = self.defaults().string(forKey: self.permissionKey),
              let tier = AgentPermissionTier(rawValue: raw)
        else {
            return .disabled
        }
        return tier
    }

    public func isConfigured() -> Bool {
        self.isRemoteConfigured()
    }

    public func savedRemoteURLString() -> String? {
        self.defaults().string(forKey: self.remoteURLKey)
    }

    public func savedRemoteToken() -> String? {
        self.tokenStorage.readToken(account: self.remoteTokenAccount)
    }

    public func hasSavedRemoteToken() -> Bool {
        self.savedRemoteToken() != nil
    }

    public func savedMCPToken() -> String? {
        self.tokenStorage.readToken(account: self.remoteMCPTokenAccount)
    }

    public func hasSavedMCPToken() -> Bool {
        self.savedMCPToken() != nil
    }

    public func testRemoteConnection(
        urlString: String,
        token: String,
        mcpToken: String? = nil,
        reuseSavedToken: Bool = false,
        requireMCPToken: Bool = false
    ) async throws {
        let revision = self.connectionRevision
        let baseURL = try Self.normalizedRemoteURL(urlString)
        let effectiveToken = try self.resolveToken(token, reuseSavedToken: reuseSavedToken).value
        let effectiveMCPToken = try self.resolveMCPToken(
            mcpToken,
            reuseSavedToken: reuseSavedToken,
            required: requireMCPToken
        )?.value

        let healthData = try await self.performRemoteRequest(
            baseURL: baseURL,
            path: "health",
            method: "GET",
            token: nil,
            body: nil
        )
        try self.checkConnection(revision)
        let health = try AgentJSONCoding.decoder.decode(AgentRemoteHealthResponse.self, from: healthData)
        guard health.status == "ok" else {
            throw AgentExchangeError.remoteRequestFailed(
                statusCode: 0,
                message: "Unexpected /health response status: \(health.status)"
            )
        }

        let statusData = try await self.performRemoteRequest(
            baseURL: baseURL,
            path: "sync/\(self.app.rawValue)/status?limit=1",
            method: "GET",
            token: effectiveToken,
            body: nil
        )
        try self.checkConnection(revision)
        _ = try AgentJSONCoding.decoder.decode(AgentRemoteStatusResponse.self, from: statusData)

        if let effectiveMCPToken {
            let pingBody = Data(#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.utf8)
            do {
                _ = try await self.performRemoteRequest(
                    baseURL: baseURL,
                    path: "mcp",
                    method: "POST",
                    token: effectiveMCPToken,
                    body: pingBody
                )
                try self.checkConnection(revision)
            } catch let AgentExchangeError.remoteRequestFailed(statusCode, _) {
                throw AgentExchangeError.remoteRequestFailed(
                    statusCode: statusCode,
                    message: "AI MCP Token verification failed (HTTP \(statusCode)). Make sure you entered CHAOX_MCP_TOKEN, not CHAOX_SYNC_TOKEN."
                )
            }
        }
    }

    public func saveRemoteConfiguration(
        urlString: String,
        token: String,
        mcpToken: String? = nil,
        reuseSavedToken: Bool = false,
        requireMCPToken: Bool = false,
        defaultPermission: AgentPermissionTier = .appendOnly,
        policy: AgentPermissionPolicy? = nil
    ) throws {
        let baseURL = try Self.normalizedRemoteURL(urlString)
        let resolvedToken = try self.resolveToken(token, reuseSavedToken: reuseSavedToken)
        let resolvedMCP = try self.resolveMCPToken(
            mcpToken,
            reuseSavedToken: reuseSavedToken,
            required: requireMCPToken
        )
        let previousToken = resolvedToken.shouldSave ? self.savedRemoteToken() : resolvedToken.value
        let tokenChanged = previousToken != resolvedToken.value
        let replacing = self.savedRemoteURLString() != baseURL.absoluteString || tokenChanged
        if tokenChanged {
            try self.tokenStorage.saveToken(resolvedToken.value, account: self.remoteTokenAccount)
        }
        do {
            if let resolvedMCP, resolvedMCP.shouldSave {
                try self.tokenStorage.saveToken(resolvedMCP.value, account: self.remoteMCPTokenAccount)
            } else if resolvedMCP == nil, !reuseSavedToken {
                self.tokenStorage.deleteToken(account: self.remoteMCPTokenAccount)
            }
        } catch {
            if tokenChanged { self.restoreSyncToken(previousToken) }
            throw error
        }

        let store = self.defaults()
        if replacing { self.clearCachedConnection(in: store) }
        store.set(baseURL.absoluteString, forKey: self.remoteURLKey)
        store.removeObject(forKey: self.lastErrorKey)
        self.removeLegacyFolderDefaults(from: store)
        let revision = self.connectionRevision
        defer {
            if self.connectionRevision == revision { self.connectionChanged() }
        }
        if let policy {
            var acknowledged = policy
            acknowledged.consentAcknowledged = true
            acknowledged.updatedAt = Date()
            self.setPolicy(acknowledged)
        } else if let existing = self.storedPolicy(), existing.allowsExchangeAccess {
            if !existing.consentAcknowledged {
                var acknowledged = existing
                acknowledged.consentAcknowledged = true
                acknowledged.updatedAt = Date()
                self.setPolicy(acknowledged)
            }
        } else {
            let legacy = self.legacyPermissionTier()
            let chosenTier = legacy == .disabled ? defaultPermission : legacy
            let nextPolicy = AgentPermissionPolicy.preset(
                for: chosenTier,
                app: self.app,
                consentAcknowledged: true,
                updatedAt: Date()
            )
            self.setPolicy(nextPolicy)
        }
    }

    /// Keychain writes are separate. Never allow a failed pair update to send
    /// the new sync token to the previously saved endpoint.
    private func restoreSyncToken(_ previous: String?) {
        if let previous,
           (try? self.tokenStorage.saveToken(previous, account: self.remoteTokenAccount)) != nil {
            return
        }
        // No usable prior token. Detach any URL before best-effort removal
        // of the uncommitted token. Leave the saved permissions untouched.
        let store = self.defaults()
        store.removeObject(forKey: self.remoteURLKey)
        self.clearCachedConnection(in: store)
        self.tokenStorage.deleteToken(account: self.remoteTokenAccount)
        self.connectionChanged()
    }

    public func clearRemoteConfiguration() {
        self.tokenStorage.deleteToken(account: self.remoteTokenAccount)
        self.tokenStorage.deleteToken(account: self.remoteMCPTokenAccount)
        let store = self.defaults()
        store.removeObject(forKey: self.remoteURLKey)
        self.clearCachedConnection(in: store)
        store.removeObject(forKey: self.policyKey)
        self.removeLegacyFolderDefaults(from: store)
        store.set(AgentPermissionTier.disabled.rawValue, forKey: self.permissionKey)
        self.connectionChanged()
    }

    private func clearCachedConnection(in store: UserDefaults) {
        store.removeObject(forKey: self.lastSyncKey)
        store.removeObject(forKey: self.lastErrorKey)
        store.removeObject(forKey: self.pendingInboxCountKey)
        store.removeObject(forKey: self.recentReceiptsKey)
        store.removeObject(forKey: self.tokenModeKey)
        store.removeObject(forKey: self.attentionAcknowledgedAtKey)
    }

    public func wipeRemoteAndClearConfiguration() async throws {
        try await self.acquireLock()
        defer { self.releaseLock() }
        let revision = self.connectionRevision
        if let config = self.remoteEndpointConfig() {
            _ = try await self.performRemoteRequest(
                baseURL: config.baseURL,
                path: "sync/\(self.app.rawValue)/data",
                method: "DELETE",
                token: config.token,
                body: nil
            )
        }
        try self.checkConnection(revision)
        self.clearRemoteConfiguration()
    }

    private struct SnapshotReceiptsResponse: Decodable {
        let recentReceipts: [AgentReceipt]?
    }

    private struct DismissReceiptsResponse: Decodable {
        let deletedCount: Int?
    }

    public func acknowledgeAttentionReceipts(through date: Date? = nil) {
        let store = self.defaults()
        let cutoff: Date = if let date {
            date
        } else {
            [Date(), self.cachedReceipts(from: store).map(\.processedAt).max()]
                .compactMap(\.self)
                .max() ?? Date()
        }
        if let previous = store.object(forKey: self.attentionAcknowledgedAtKey) as? Date, previous >= cutoff { return }
        store.set(cutoff, forKey: self.attentionAcknowledgedAtKey)
    }

    @discardableResult
    public func dismissIssueReceipts(requestId: String? = nil) async throws -> Int {
        try await self.acquireLock()
        defer { self.releaseLock() }
        let revision = self.connectionRevision

        guard let config = self.remoteEndpointConfig() else {
            throw AgentExchangeError.notConfigured
        }

        let trimmedRequestId = requestId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyRequestId = (trimmedRequestId?.isEmpty == false) ? trimmedRequestId : nil
        let path: String
        if let nonEmptyRequestId {
            var components = URLComponents()
            components.queryItems = [URLQueryItem(name: "requestId", value: nonEmptyRequestId)]
            let query = components.percentEncodedQuery ?? ""
            path = query.isEmpty
                ? "sync/\(self.app.rawValue)/receipts"
                : "sync/\(self.app.rawValue)/receipts?\(query)"
        } else {
            path = "sync/\(self.app.rawValue)/receipts"
        }

        let data = try await self.performRemoteRequest(
            baseURL: config.baseURL,
            path: path,
            method: "DELETE",
            token: config.token,
            body: nil
        )

        try self.checkConnection(revision)
        defer { self.invalidateStatusReads() }
        let decodedCount: Int? = if !data.isEmpty,
            let decoded = try? AgentJSONCoding.decoder.decode(
                DismissReceiptsResponse.self,
                from: data
            )
        {
            decoded.deletedCount
        } else {
            nil
        }

        let store = self.defaults()
        let existing = self.cachedReceipts(from: store)
        let pruned: [AgentReceipt] = if let nonEmptyRequestId {
            existing.filter { $0.requestId != nonEmptyRequestId }
        } else {
            existing.filter { $0.status != .rejected && $0.status != .failed }
        }
        let localRemovedCount = existing.count - pruned.count
        self.persistCachedStatus(
            pendingInboxCount: self.cachedPendingInboxCount(from: store),
            recentReceipts: pruned,
            to: store
        )

        let acknowledgedAt = store.object(forKey: self.attentionAcknowledgedAtKey) as? Date
        let remainingUnacknowledgedIssues = pruned.count { receipt in
            guard receipt.status == .rejected || receipt.status == .failed else {
                return false
            }
            if let acknowledgedAt {
                return receipt.processedAt > acknowledgedAt
            }
            return true
        }
        if remainingUnacknowledgedIssues == 0 {
            self.acknowledgeAttentionReceipts()
        }

        return decodedCount ?? localRemovedCount
    }

    public func loadStatus(receiptLimit: Int = 50) async -> AgentExchangeStatus {
        guard !Task.isCancelled else { return self.cachedStatus() }
        let limit = max(1, min(receiptLimit, Self.maxCachedReceipts))
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if self.statusReads[limit] == nil {
                    let task = Task {
                        let result = await self.loadRemoteStatus(receiptLimit: limit)
                        guard !Task.isCancelled else { return }
                        self.finishStatusRead(limit: limit, result: result)
                    }
                    self.statusReads[limit] = StatusRead(task: task)
                }
                self.statusReads[limit]?.waiters[id] = continuation
            }
        } onCancel: {
            Task { await self.cancelStatusWaiter(id, limit: limit) }
        }
    }

    private func cancelStatusWaiter(_ id: UUID, limit: Int) {
        guard let waiter = self.statusReads[limit]?.waiters.removeValue(forKey: id) else { return }
        if self.statusReads[limit]?.waiters.isEmpty == true {
            self.statusReads.removeValue(forKey: limit)?.task.cancel()
        }
        waiter.resume(returning: self.cachedStatus())
    }

    private func finishStatusRead(limit: Int, result: AgentExchangeStatus) {
        guard let read = self.statusReads.removeValue(forKey: limit) else { return }
        for waiter in read.waiters.values { waiter.resume(returning: result) }
    }

    /// A successful local sync, a failed write or an endpoint change is newer
    /// than any status request already on the wire. Release every reader now.
    private func invalidateStatusReads() {
        guard !self.statusReads.isEmpty else { return }
        let current = self.cachedStatus()
        for read in self.statusReads.values {
            read.task.cancel()
            for waiter in read.waiters.values { waiter.resume(returning: current) }
        }
        self.statusReads.removeAll()
    }

    public func cachedStatus() -> AgentExchangeStatus {
        let store = self.defaults()
        let policy = self.currentPolicy()
        let isConfigured = self.isRemoteConfigured()
        return AgentExchangeStatus(
            isConfigured: isConfigured,
            permission: policy.derivedTier,
            policy: policy,
            lastSyncAt: store.object(forKey: self.lastSyncKey) as? Date,
            pendingInboxCount: isConfigured ? self.cachedPendingInboxCount(from: store) : 0,
            recentReceipts: isConfigured ? self.cachedReceipts(from: store) : [],
            lastError: store.string(forKey: self.lastErrorKey),
            remoteEndpointURL: self.savedRemoteURLString(),
            tokenMode: isConfigured ? self.cachedTokenMode(from: store) : .legacy,
            hasSavedMCPToken: isConfigured && self.hasSavedMCPToken(),
            attentionAcknowledgedAt: isConfigured
                ? store.object(forKey: self.attentionAcknowledgedAtKey) as? Date
                : nil
        )
    }

    private func cachedTokenMode(from store: UserDefaults) -> AgentTokenMode {
        guard let raw = store.string(forKey: self.tokenModeKey),
              let mode = AgentTokenMode(rawValue: raw)
        else {
            return .legacy
        }
        return mode
    }

    public func publishSnapshot(
        metadata: AgentAppMetadata,
        catalog: some Encodable,
        summary: some Encodable,
        datasets: [String: JSONValue]? = nil,
        now: Date = Date()
    ) async throws {
        try await self.acquireLock()
        defer { self.releaseLock() }

        let policy = self.currentPolicy()
        let catalogJSON = policy.allowRead ? try JSONValue.fromEncodable(catalog) : nil
        let summaryJSON = policy.allowRead ? try JSONValue.fromEncodable(summary) : nil
        let effectiveDatasets: [String: JSONValue]? = policy.allowRead ? datasets : [:]
        try await self.publishRemoteSnapshot(
            metadata: metadata,
            catalog: catalogJSON,
            summary: summaryJSON,
            datasets: effectiveDatasets,
            now: now
        )
    }

    public func publishPermissionManifest(
        metadata: AgentAppMetadata,
        now: Date = Date()
    ) async throws {
        try await self.acquireLock()
        defer { self.releaseLock() }

        let policy = self.currentPolicy()
        let clearedDatasets: [String: JSONValue]? = policy.allowRead ? nil : [:]
        try await self.publishRemoteSnapshot(
            metadata: metadata,
            catalog: nil,
            summary: nil,
            datasets: clearedDatasets,
            now: now
        )
    }

    public func processInbox(
        now: Date = Date(),
        handler: @Sendable (AgentInboxEnvelope) async -> AgentInboxOutcome
    ) async throws -> AgentInboxRunResult {
        try await self.acquireLock()
        defer { self.releaseLock() }

        return try await self.processRemoteInbox(now: now, handler: handler)
    }

    public func fetchWuxuDelta(
        since: Date? = nil,
        includeDeleted: Bool = true
    ) async throws -> AgentRemoteWuxuDeltaResponse {
        let revision = self.connectionRevision
        guard let config = self.remoteEndpointConfig() else {
            throw AgentExchangeError.notConfigured
        }

        var queryItems = [
            URLQueryItem(name: "includeDeleted", value: includeDeleted ? "1" : "0")
        ]
        if let since {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            queryItems.append(URLQueryItem(name: "since", value: formatter.string(from: since)))
        }

        var components = URLComponents()
        components.queryItems = queryItems
        let path: String = if let query = components.percentEncodedQuery, !query.isEmpty {
            "sync/csteix/wuxu?\(query)"
        } else {
            "sync/csteix/wuxu"
        }

        let data = try await self.performRemoteRequest(
            baseURL: config.baseURL,
            path: path,
            method: "GET",
            token: config.token,
            body: nil
        )
        try self.checkConnection(revision)
        return try AgentJSONCoding.decoder.decode(AgentRemoteWuxuDeltaResponse.self, from: data)
    }

    private func resolveToken(
        _ token: String,
        reuseSavedToken: Bool
    ) throws -> (value: String, shouldSave: Bool) {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return (trimmed, true)
        }
        if reuseSavedToken,
           let saved = self.savedRemoteToken(),
           !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            return (saved, false)
        }
        throw AgentExchangeError.missingRemoteToken
    }

    private func resolveMCPToken(
        _ mcpToken: String?,
        reuseSavedToken: Bool,
        required: Bool
    ) throws -> (value: String, shouldSave: Bool)? {
        let trimmed = mcpToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !trimmed.isEmpty {
            return (trimmed, true)
        }
        if reuseSavedToken,
           let saved = self.savedMCPToken(),
           !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            return (saved, false)
        }
        if required {
            throw AgentExchangeError.missingMCPToken
        }
        return nil
    }

    private func cachedPendingInboxCount(from store: UserDefaults) -> Int {
        max(0, store.integer(forKey: self.pendingInboxCountKey))
    }

    private func cachedReceipts(from store: UserDefaults) -> [AgentReceipt] {
        guard let data = store.data(forKey: self.recentReceiptsKey),
              let decoded = try? AgentJSONCoding.decoder.decode([AgentReceipt].self, from: data)
        else {
            return []
        }
        return Array(decoded.prefix(Self.maxCachedReceipts))
    }

    private func persistCachedStatus(
        pendingInboxCount: Int,
        recentReceipts: [AgentReceipt],
        to store: UserDefaults
    ) {
        store.set(max(0, pendingInboxCount), forKey: self.pendingInboxCountKey)
        let capped = Array(recentReceipts.prefix(Self.maxCachedReceipts))
        if let encoded = try? AgentJSONCoding.compactEncoder.encode(capped) {
            store.set(encoded, forKey: self.recentReceiptsKey)
        }
    }

    private static func mergeRecentReceipts(
        incomingChronological: [AgentReceipt],
        existing: [AgentReceipt]
    ) -> [AgentReceipt] {
        var seenRequestIds = Set<String>()
        var merged: [AgentReceipt] = []
        merged.reserveCapacity(min(Self.maxCachedReceipts, incomingChronological.count + existing.count))

        for receipt in incomingChronological.reversed() + existing
            where seenRequestIds.insert(receipt.requestId).inserted
        {
            merged.append(receipt)
            if merged.count == Self.maxCachedReceipts {
                break
            }
        }
        return merged
    }

    private static func isCancellationError(_ error: any Error) -> Bool {
        if error is CancellationError {
            return true
        }
        if let urlError = error as? URLError, urlError.code == .cancelled {
            return true
        }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
    }

    private func removeLegacyFolderDefaults(from store: UserDefaults) {
        store.removeObject(forKey: self.legacyFolderBookmarkKey)
        store.removeObject(forKey: self.legacyFolderNameKey)
        store.removeObject(forKey: self.legacyTransportModeKey)
    }

    private func isRemoteConfigured() -> Bool {
        self.remoteEndpointConfig() != nil
    }

    private func loadRemoteStatus(receiptLimit: Int) async -> AgentExchangeStatus {
        guard !Task.isCancelled else { return self.cachedStatus() }
        let store = self.defaults()
        let policy = self.currentPolicy()
        let permission = policy.derivedTier
        let lastSyncAt = store.object(forKey: self.lastSyncKey) as? Date
        let cachedError = store.string(forKey: self.lastErrorKey)
        guard let (baseURL, token) = self.remoteEndpointConfig() else {
            return AgentExchangeStatus(
                isConfigured: false,
                permission: permission,
                policy: policy,
                lastSyncAt: lastSyncAt,
                pendingInboxCount: 0,
                recentReceipts: [],
                lastError: cachedError,
                remoteEndpointURL: self.savedRemoteURLString()
            )
        }

        do {
            let data = try await self.performRemoteRequest(
                baseURL: baseURL,
                path: "sync/\(self.app.rawValue)/status?limit=\(receiptLimit)",
                method: "GET",
                token: token,
                body: nil
            )
            try Task.checkCancellation()
            let decoded = try AgentJSONCoding.decoder.decode(AgentRemoteStatusResponse.self, from: data)
            let resolvedTokenMode = decoded.tokenMode ?? .legacy
            store.set(resolvedTokenMode.rawValue, forKey: self.tokenModeKey)
            self.persistCachedStatus(
                pendingInboxCount: decoded.pendingInboxCount,
                recentReceipts: decoded.recentReceipts,
                to: store
            )
            let acknowledgedAt = store.object(forKey: self.attentionAcknowledgedAtKey) as? Date
            return AgentExchangeStatus(
                isConfigured: true,
                permission: permission,
                policy: policy,
                lastSyncAt: decoded.lastSyncAt ?? lastSyncAt,
                pendingInboxCount: decoded.pendingInboxCount,
                recentReceipts: decoded.recentReceipts,
                lastError: nil,
                remoteEndpointURL: baseURL.absoluteString,
                tokenMode: resolvedTokenMode,
                hasSavedMCPToken: self.hasSavedMCPToken(),
                attentionAcknowledgedAt: acknowledgedAt
            )
        } catch {
            let resolvedError = Self.isCancellationError(error) ? cachedError : error.localizedDescription
            let acknowledgedAt = store.object(forKey: self.attentionAcknowledgedAtKey) as? Date
            return AgentExchangeStatus(
                isConfigured: true,
                permission: permission,
                policy: policy,
                lastSyncAt: lastSyncAt,
                pendingInboxCount: self.cachedPendingInboxCount(from: store),
                recentReceipts: self.cachedReceipts(from: store),
                lastError: resolvedError,
                remoteEndpointURL: baseURL.absoluteString,
                tokenMode: self.cachedTokenMode(from: store),
                hasSavedMCPToken: self.hasSavedMCPToken(),
                attentionAcknowledgedAt: acknowledgedAt
            )
        }
    }

    private func publishRemoteSnapshot(
        metadata: AgentAppMetadata,
        catalog: JSONValue?,
        summary: JSONValue?,
        datasets: [String: JSONValue]?,
        now: Date
    ) async throws {
        guard let config = self.remoteEndpointConfig() else { return }
        let revision = self.connectionRevision

        let policy = self.currentPolicy()
        let permission = policy.derivedTier
        let body = AgentRemoteSnapshotRequest(
            metadata: metadata,
            permission: permission,
            policy: policy,
            lastSyncAt: now,
            catalog: policy.allowRead ? catalog : nil,
            summary: policy.allowRead ? summary : nil,
            datasets: policy.allowRead ? datasets : [:]
        )
        do {
            let payload = try AgentJSONCoding.compactEncoder.encode(body)
            let responseData = try await self.performRemoteRequest(
                baseURL: config.baseURL,
                path: "sync/\(self.app.rawValue)/snapshot",
                method: "PUT",
                token: config.token,
                body: payload
            )
            try self.checkConnection(revision)
            let store = self.defaults()
            store.set(now, forKey: self.lastSyncKey)
            store.removeObject(forKey: self.lastErrorKey)
            if !responseData.isEmpty,
               let decoded = try? AgentJSONCoding.decoder.decode(
                   SnapshotReceiptsResponse.self,
                   from: responseData
               ),
               let serverReceipts = decoded.recentReceipts
            {
                self.persistCachedStatus(
                    pendingInboxCount: self.cachedPendingInboxCount(from: store),
                    recentReceipts: serverReceipts,
                    to: store
                )
            }
            self.invalidateStatusReads()
        } catch {
            try self.checkConnection(revision)
            if !Self.isCancellationError(error) {
                self.defaults().set(error.localizedDescription, forKey: self.lastErrorKey)
                self.invalidateStatusReads()
            }
            throw error
        }
    }

    private func processRemoteInbox(
        now: Date,
        handler: @Sendable (AgentInboxEnvelope) async -> AgentInboxOutcome
    ) async throws -> AgentInboxRunResult {
        let revision = self.connectionRevision
        let policy = self.currentPolicy()
        let permission = policy.derivedTier
        guard (permission.allowsExchangeAccess || policy.allowsExchangeAccess),
              let config = self.remoteEndpointConfig()
        else {
            return AgentInboxRunResult()
        }

        do {
            let inboxData = try await self.performRemoteRequest(
                baseURL: config.baseURL,
                path: "sync/\(self.app.rawValue)/inbox",
                method: "GET",
                token: config.token,
                body: nil
            )
            try self.checkConnection(revision)
            let inboxResponse = try AgentJSONCoding.decoder.decode(AgentRemoteInboxResponse.self, from: inboxData)

            var result = AgentInboxRunResult()
            for envelope in inboxResponse.envelopes {
                let receipt = await self.evaluateEnvelope(
                    envelope,
                    permission: permission,
                    policy: policy,
                    now: now,
                    handler: handler
                )
                try self.checkConnection(revision)
                result.processedCount += 1
                result.receipts.append(receipt)
                switch receipt.status {
                case .applied:
                    result.appliedCount += 1
                case .duplicate:
                    result.duplicateCount += 1
                case .rejected:
                    result.rejectedCount += 1
                case .failed:
                    result.failedCount += 1
                }
            }

            if !result.receipts.isEmpty {
                let ackBody = try AgentJSONCoding.compactEncoder.encode(AgentRemoteAckRequest(receipts: result.receipts))
                _ = try await self.performRemoteRequest(
                    baseURL: config.baseURL,
                    path: "sync/\(self.app.rawValue)/ack",
                    method: "POST",
                    token: config.token,
                    body: ackBody
                )
            }

            try self.checkConnection(revision)
            let store = self.defaults()
            store.set(now, forKey: self.lastSyncKey)
            store.removeObject(forKey: self.lastErrorKey)
            let baseReceipts = inboxResponse.recentReceipts ?? self.cachedReceipts(from: store)
            let updatedReceipts = result.receipts.isEmpty
                ? baseReceipts
                : Self.mergeRecentReceipts(
                    incomingChronological: result.receipts,
                    existing: baseReceipts
                )
            self.persistCachedStatus(
                pendingInboxCount: 0,
                recentReceipts: updatedReceipts,
                to: store
            )
            self.invalidateStatusReads()
            return result
        } catch {
            try self.checkConnection(revision)
            if !Self.isCancellationError(error) {
                self.defaults().set(error.localizedDescription, forKey: self.lastErrorKey)
                self.invalidateStatusReads()
            }
            throw error
        }
    }

    func evaluateEnvelope(
        _ envelope: AgentInboxEnvelope,
        permission: AgentPermissionTier,
        policy: AgentPermissionPolicy? = nil,
        now: Date,
        handler: @Sendable (AgentInboxEnvelope) async -> AgentInboxOutcome
    ) async -> AgentReceipt {
        if envelope.schemaVersion != AgentProtocolConstants.schemaVersion {
            return AgentReceipt(
                requestId: envelope.requestId,
                app: self.app,
                operation: envelope.operation,
                status: .rejected,
                processedAt: now,
                errorCode: "unsupported_schema",
                errorMessage: "Unsupported schemaVersion: \(envelope.schemaVersion)"
            )
        }
        if envelope.app != self.app {
            return AgentReceipt(
                requestId: envelope.requestId,
                app: self.app,
                operation: envelope.operation,
                status: .rejected,
                processedAt: now,
                errorCode: "app_mismatch",
                errorMessage: "Expected app \(self.app.rawValue), got \(envelope.app.rawValue)"
            )
        }
        let resolvedPolicy = policy ?? AgentPermissionPolicy.preset(for: permission, app: self.app)
        if !permission.allows(operation: envelope.operation)
            || !resolvedPolicy.allows(operation: envelope.operation, app: self.app)
        {
            return AgentReceipt(
                requestId: envelope.requestId,
                app: self.app,
                operation: envelope.operation,
                status: .rejected,
                processedAt: now,
                errorCode: "permission_denied",
                errorMessage: "Current permission policy does not allow '\(envelope.operation)'."
            )
        }
        let outcome = await handler(envelope)
        return Self.makeReceipt(from: outcome, envelope: envelope, now: now)
    }

    private static func makeReceipt(
        from outcome: AgentInboxOutcome,
        envelope: AgentInboxEnvelope,
        now: Date
    ) -> AgentReceipt {
        switch outcome {
        case let .applied(recordId, stableId, summary, details):
            AgentReceipt(
                requestId: envelope.requestId,
                app: envelope.app,
                operation: envelope.operation,
                status: .applied,
                processedAt: now,
                recordId: recordId,
                stableId: stableId,
                summary: summary,
                details: details
            )
        case let .duplicate(recordId, stableId, summary, details):
            AgentReceipt(
                requestId: envelope.requestId,
                app: envelope.app,
                operation: envelope.operation,
                status: .duplicate,
                processedAt: now,
                recordId: recordId,
                stableId: stableId,
                summary: summary,
                details: details
            )
        case let .rejected(errorCode, message):
            AgentReceipt(
                requestId: envelope.requestId,
                app: envelope.app,
                operation: envelope.operation,
                status: .rejected,
                processedAt: now,
                errorCode: errorCode,
                errorMessage: message
            )
        case let .failed(errorCode, message):
            AgentReceipt(
                requestId: envelope.requestId,
                app: envelope.app,
                operation: envelope.operation,
                status: .failed,
                processedAt: now,
                errorCode: errorCode,
                errorMessage: message
            )
        }
    }

    private func remoteEndpointConfig() -> (baseURL: URL, token: String)? {
        guard let rawURL = self.defaults().string(forKey: self.remoteURLKey),
              let baseURL = try? Self.normalizedRemoteURL(rawURL),
              let token = self.tokenStorage.readToken(account: self.remoteTokenAccount)
        else {
            return nil
        }
        return (baseURL, token)
    }

    private func performRemoteRequest(
        baseURL: URL,
        path: String,
        method: String,
        token: String?,
        body: Data?
    ) async throws -> Data {
        let relative = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(baseURL.absoluteString)/\(relative)") else {
            throw AgentExchangeError.invalidRemoteURL("Unable to construct URL for '\(relative)'.")
        }

        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }

        let (data, response) = try await self.urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw AgentExchangeError.remoteRequestFailed(statusCode: 0, message: "Non-HTTP response received.")
        }
        guard (200 ..< 300).contains(http.statusCode) else {
            let errorMessage = Self.extractRemoteErrorMessage(from: data)
                ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw AgentExchangeError.remoteRequestFailed(statusCode: http.statusCode, message: errorMessage)
        }
        return data
    }

    private static func extractRemoteErrorMessage(from data: Data) -> String? {
        guard !data.isEmpty,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = json["error"] as? String,
              !error.isEmpty
        else {
            return nil
        }
        return error
    }

    static func normalizedRemoteURL(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = URL(string: trimmed),
              let scheme = parsed.scheme?.lowercased(),
              let host = parsed.host?.lowercased(),
              !host.isEmpty
        else {
            throw AgentExchangeError.invalidRemoteURL("Enter a valid endpoint URL starting with https://.")
        }

        let isLocalhost = host == "localhost" || host == "127.0.0.1" || host == "::1"
        guard scheme == "https" || (scheme == "http" && isLocalhost) else {
            throw AgentExchangeError.invalidRemoteURL(
                "Only https:// endpoints are allowed (http:// is restricted to localhost)."
            )
        }
        guard parsed.user == nil, parsed.password == nil else {
            throw AgentExchangeError.invalidRemoteURL(
                "Endpoint URL must not include embedded credentials. Use Bearer Token instead."
            )
        }

        guard var components = URLComponents(url: parsed, resolvingAgainstBaseURL: false) else {
            throw AgentExchangeError.invalidRemoteURL("Invalid URL format.")
        }
        components.query = nil
        components.fragment = nil
        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        if path.hasSuffix("/mcp") {
            path.removeLast(4)
        }
        while path.hasSuffix("/") {
            path.removeLast()
        }
        components.path = path
        guard let finalURL = components.url else {
            throw AgentExchangeError.invalidRemoteURL("Invalid URL format.")
        }
        return finalURL
    }
}
