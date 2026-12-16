@testable import CHAOXAgentKit
import Foundation
import Testing

@Suite("AgentExchangeStore")
struct AgentExchangeStoreTests {
    @Test("Decodes fractional-seconds ISO8601 strings written by JavaScript clients")
    func decodesFractionalISO8601Dates() throws {
        let json = """
        {
          "schemaVersion": "chaox-agent/v1",
          "requestId": "js-1",
          "app": "bx",
          "op": "record_food",
          "createdAt": "2026-11-21T11:30:00.123Z",
          "payload": {
            "mealType": "lunch",
            "name": "Salad",
            "calories": 420
          }
        }
        """
        let envelope = try AgentJSONCoding.decoder.decode(
            AgentInboxEnvelope.self,
            from: Data(json.utf8)
        )
        #expect(envelope.requestId == "js-1")
        #expect(envelope.operation == "record_food")
        #expect(envelope.payload["calories"]?.intValue == 420)
    }

    @Test("AgentEndpointParser builds pretty MCP JSON config snippets with and without tokens")
    func buildsMCPConfigSnippets() throws {
        let withToken = try #require(
            AgentEndpointParser.mcpConfigSnippet(
                for: "https://chaox.workers.dev/mcp/",
                token: "  tok_0123456789abcdef  "
            )
        )
        #expect(!withToken.contains(#"\/"#))
        let parsedObject = try #require(
            try JSONSerialization.jsonObject(with: Data(withToken.utf8)) as? [String: Any]
        )
        let servers = try #require(parsedObject["mcpServers"] as? [String: Any])
        let chaoxServer = try #require(servers["chaox-agent"] as? [String: Any])
        #expect(chaoxServer["url"] as? String == "https://chaox.workers.dev/mcp")
        let headers = try #require(chaoxServer["headers"] as? [String: String])
        #expect(headers["Authorization"] == "Bearer tok_0123456789abcdef")

        let roundTripped = AgentEndpointParser.parse(withToken)
        #expect(roundTripped.url == "https://chaox.workers.dev")
        #expect(roundTripped.token == "tok_0123456789abcdef")

        for omittedToken in [nil, "", "   \n\t "] as [String?] {
            let withoutToken = try #require(
                AgentEndpointParser.mcpConfigSnippet(
                    for: "http://localhost:8787",
                    token: omittedToken
                )
            )
            let obj = try #require(
                try JSONSerialization.jsonObject(with: Data(withoutToken.utf8)) as? [String: Any]
            )
            let mcpServers = try #require(obj["mcpServers"] as? [String: Any])
            let server = try #require(mcpServers["chaox-agent"] as? [String: Any])
            #expect(server["url"] as? String == "http://localhost:8787/mcp")
            #expect(server["headers"] == nil)
        }

        #expect(AgentEndpointParser.mcpConfigSnippet(for: "http://example.com", token: "tok") == nil)
        #expect(AgentEndpointParser.mcpConfigSnippet(for: "not a url", token: "tok") == nil)

        let splitSnippet = try #require(
            AgentEndpointParser.mcpConfigSnippet(
                for: "https://agent.example.com/mcp",
                token: "sync-secret-should-not-leak",
                tokenMode: .split
            )
        )
        #expect(!splitSnippet.contains("sync-secret-should-not-leak"))
        #expect(splitSnippet.contains(AgentEndpointParser.splitMCPTokenPlaceholder))

        let splitWithMCP = try #require(
            AgentEndpointParser.mcpConfigSnippet(
                for: "https://agent.example.com/mcp",
                token: "sync-secret-should-not-leak",
                tokenMode: .split,
                mcpToken: "mcp-real-secret-88"
            )
        )
        #expect(!splitWithMCP.contains("sync-secret-should-not-leak"))
        #expect(splitWithMCP.contains("Bearer mcp-real-secret-88"))
    }

    @Test("AgentEndpointParser builds and round-trips concise client config snippets")
    func buildsClientConfigSnippets() throws {
        let shortSnippet = try #require(
            AgentEndpointParser.clientConfigSnippet(
                for: "https://chaox.workers.dev/mcp/",
                token: "  tok_1234  "
            )
        )
        #expect(shortSnippet == "URL: https://chaox.workers.dev\nToken: tok_1234")
        let shortParsed = AgentEndpointParser.parse(shortSnippet)
        #expect(shortParsed.url == "https://chaox.workers.dev")
        #expect(shortParsed.token == "tok_1234")

        let fullSnippet = try #require(
            AgentEndpointParser.clientConfigSnippet(
                for: "https://agent.example.com/mcp",
                token: "tok_0123456789abcdef"
            )
        )
        #expect(fullSnippet == "URL: https://agent.example.com\nToken: tok_0123456789abcdef")
        let fullParsed = AgentEndpointParser.parse(fullSnippet)
        #expect(fullParsed.url == "https://agent.example.com")
        #expect(fullParsed.token == "tok_0123456789abcdef")

        for omittedToken in [nil, "", "   \n\t "] as [String?] {
            let urlOnly = try #require(
                AgentEndpointParser.clientConfigSnippet(
                    for: "http://localhost:8787/mcp",
                    token: omittedToken
                )
            )
            #expect(urlOnly == "URL: http://localhost:8787")
            let parsed = AgentEndpointParser.parse(urlOnly)
            #expect(parsed.url == "http://localhost:8787")
            #expect(parsed.token == nil)
        }

        #expect(AgentEndpointParser.clientConfigSnippet(for: "http://example.com", token: "tok_1234") == nil)
        #expect(AgentEndpointParser.clientConfigSnippet(for: "not a url", token: "tok_1234") == nil)
    }

    @Test("AgentEndpointParser parses JSON, labeled Chinese, 2-line, and space-flattened pastes cleanly")
    func parsesDiverseFormatsWithoutFalsePositives() {
        let jsonInput = #"{"url":"https://chaox.workers.dev/mcp","token":"short_8c"}"#
        let parsedJSON = AgentEndpointParser.parse(jsonInput)
        #expect(parsedJSON.url == "https://chaox.workers.dev")
        #expect(parsedJSON.token == "short_8c")

        let zhInput = "\u{5730}\u{5740}\u{FF1A}https://chaox.workers.dev\n\u{4EE4}\u{724C}\u{FF1A}tok_zh_88"
        let parsedZh = AgentEndpointParser.parse(zhInput)
        #expect(parsedZh.url == "https://chaox.workers.dev")
        #expect(parsedZh.token == "tok_zh_88")

        let twoLine = "https://agent.example.com\nmy-token-123"
        let parsedTwoLine = AgentEndpointParser.parse(twoLine)
        #expect(parsedTwoLine.url == "https://agent.example.com")
        #expect(parsedTwoLine.token == "my-token-123")

        let flattened = "https://agent.example.com my-token-123"
        let parsedFlattened = AgentEndpointParser.parse(flattened)
        #expect(parsedFlattened.url == "https://agent.example.com")
        #expect(parsedFlattened.token == "my-token-123")

        let prose = "Connect to https://agent.example.com please"
        let parsedProse = AgentEndpointParser.parse(prose)
        #expect(parsedProse.url == "https://agent.example.com")
        #expect(parsedProse.token == nil)

        let urlContainingToken = "https://example-token-host.chaox.workers.dev/token/12345678"
        let parsedURLOnly = AgentEndpointParser.parse(urlContainingToken)
        #expect(parsedURLOnly.url == urlContainingToken)
        #expect(parsedURLOnly.token == nil)
    }

    @Test("AgentEndpointParser reconciles direct field pastes without breaking typing or overwriting user edits")
    func reconcilesDirectFieldEditsAndClipboardPastes() throws {
        let clientSnippet = try #require(
            AgentEndpointParser.clientConfigSnippet(
                for: "https://agent.example.com",
                token: "tok_client_1234"
            )
        )
        let mcpSnippet = try #require(
            AgentEndpointParser.mcpConfigSnippet(
                for: "https://agent.example.com",
                token: "tok_agent_5678"
            )
        )

        let pastedClientIntoURL = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: clientSnippet,
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(pastedClientIntoURL == AgentCredentialInputUpdate(
            url: "https://agent.example.com",
            token: "tok_client_1234",
            didUpdateURL: true,
            didUpdateToken: true,
            didAutoRecognizeConfig: true
        ))

        let flattenedMCP = mcpSnippet.replacingOccurrences(of: "\n", with: " ")
        let pastedMCPIntoToken = AgentEndpointParser.reconcileFieldEdit(
            field: .token,
            newValue: flattenedMCP,
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: true
        )
        #expect(pastedMCPIntoToken == AgentCredentialInputUpdate(
            url: "https://agent.example.com",
            token: "tok_agent_5678",
            didUpdateURL: true,
            didUpdateToken: true,
            didAutoRecognizeConfig: true
        ))

        let pastedBareIntoURL = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: "https://agent.example.com my-token-123",
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(pastedBareIntoURL.url == "https://agent.example.com")
        #expect(pastedBareIntoURL.token == "my-token-123")
        #expect(pastedBareIntoURL.didAutoRecognizeConfig)

        let pastedLabeledURL = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: "URL: https://agent.example.com",
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(pastedLabeledURL.url == "https://agent.example.com")
        #expect(!pastedLabeledURL.didUpdateToken)
        #expect(pastedLabeledURL.didAutoRecognizeConfig)

        let pastedBearer = AgentEndpointParser.reconcileFieldEdit(
            field: .token,
            newValue: "Bearer tok_bearer_1234",
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(pastedBearer.token == "tok_bearer_1234")
        #expect(!pastedBearer.didUpdateURL)
        #expect(pastedBearer.didAutoRecognizeConfig)

        let normalURLTyping = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: "https://agent.example.com/m",
            currentURL: "https://agent.example.com/",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(normalURLTyping.url == "https://agent.example.com/m")
        #expect(!normalURLTyping.didAutoRecognizeConfig)

        let normalTokenTyping = AgentEndpointParser.reconcileFieldEdit(
            field: .token,
            newValue: "my_manual_token_1234567890",
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(normalTokenTyping.token == "my_manual_token_1234567890")
        #expect(!normalTokenTyping.didAutoRecognizeConfig)

        let preserveEditedURL = AgentEndpointParser.reconcileFieldEdit(
            field: .token,
            newValue: clientSnippet,
            currentURL: "https://custom-edited.example.com",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(preserveEditedURL.url == "https://custom-edited.example.com")
        #expect(!preserveEditedURL.didUpdateURL)
        #expect(preserveEditedURL.token == "tok_client_1234")
        #expect(preserveEditedURL.didUpdateToken)

        let preserveManualToken = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: clientSnippet,
            currentURL: "",
            currentToken: "manual_token_keep",
            canOverwriteOtherField: false
        )
        #expect(preserveManualToken.url == "https://agent.example.com")
        #expect(preserveManualToken.didUpdateURL)
        #expect(preserveManualToken.token == "manual_token_keep")
        #expect(!preserveManualToken.didUpdateToken)

        let appendedPaste = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: "https://old.example.com" + clientSnippet,
            currentURL: "https://old.example.com",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(appendedPaste.url == "https://agent.example.com")
        #expect(appendedPaste.token == "tok_client_1234")
        #expect(appendedPaste.didUpdateURL && appendedPaste.didUpdateToken)

        #expect(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: "not valid text",
                target: .both,
                currentURL: "https://keep.example.com",
                currentToken: "keep_tok",
                hasEditedURL: true
            ) == nil
        )

        let bothPaste = try #require(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: mcpSnippet,
                target: .both,
                currentURL: "https://old.example.com",
                currentToken: "old_tok",
                hasEditedURL: true
            )
        )
        #expect(bothPaste.url == "https://agent.example.com")
        #expect(bothPaste.token == "tok_agent_5678")

        let tokenPasteRespectsEditedURL = try #require(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: clientSnippet,
                target: .token,
                currentURL: "https://edited.example.com",
                currentToken: "",
                hasEditedURL: true
            )
        )
        #expect(tokenPasteRespectsEditedURL.url == "https://edited.example.com")
        #expect(!tokenPasteRespectsEditedURL.didUpdateURL)
        #expect(tokenPasteRespectsEditedURL.token == "tok_client_1234")

        let tokenPasteUpdatesPrefilledURL = try #require(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: clientSnippet,
                target: .token,
                currentURL: "https://prefilled.example.com",
                currentToken: "",
                hasEditedURL: false
            )
        )
        #expect(tokenPasteUpdatesPrefilledURL.url == "https://agent.example.com")
        #expect(tokenPasteUpdatesPrefilledURL.didUpdateURL)
        #expect(tokenPasteUpdatesPrefilledURL.token == "tok_client_1234")

        let threeLineClient = try #require(
            AgentEndpointParser.clientConfigSnippet(
                for: "https://agent.example.com",
                token: "sync_tok_alpha123",
                mcpToken: "mcp_tok_beta456"
            )
        )
        #expect(threeLineClient == "URL: https://agent.example.com\nSync Token: sync_tok_alpha123\nMCP Token: mcp_tok_beta456")

        let parsedThree = AgentEndpointParser.parse(threeLineClient)
        #expect(parsedThree.url == "https://agent.example.com")
        #expect(parsedThree.token == "sync_tok_alpha123")
        #expect(parsedThree.mcpToken == "mcp_tok_beta456")

        let pastedThree = try #require(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: threeLineClient,
                target: .both,
                currentURL: "",
                currentToken: "",
                currentMCPToken: "",
                hasEditedURL: false
            )
        )
        #expect(pastedThree.url == "https://agent.example.com")
        #expect(pastedThree.token == "sync_tok_alpha123")
        #expect(pastedThree.mcpToken == "mcp_tok_beta456")
        #expect(pastedThree.didUpdateURL && pastedThree.didUpdateToken && pastedThree.didUpdateMCPToken)

        let pastedMCPJSONIntoMCPField = try #require(
            AgentEndpointParser.reconcileClipboardPaste(
                raw: mcpSnippet,
                target: .mcpToken,
                currentURL: "https://agent.example.com",
                currentToken: "keep_sync_tok",
                currentMCPToken: "",
                hasEditedURL: true
            )
        )
        #expect(pastedMCPJSONIntoMCPField.token == "keep_sync_tok")
        #expect(!pastedMCPJSONIntoMCPField.didUpdateToken)
        #expect(pastedMCPJSONIntoMCPField.mcpToken == "tok_agent_5678")
        #expect(pastedMCPJSONIntoMCPField.didUpdateMCPToken)
    }

    @Test("AgentEndpointParser handles code fences, Markdown bold/backticks, full-width labels, and looksLikeClientConfig")
    func parsesAIChatAndFullWidthConfigPastes() throws {
        let fencedThreeLine = """
        ```txt
        URL: https://chaox.example.com/mcp
        Sync Token: sync_fence_123456
        MCP Token: mcp_fence_654321
        ```
        """
        let parsedFenced = AgentEndpointParser.parse(fencedThreeLine)
        #expect(parsedFenced.url == "https://chaox.example.com")
        #expect(parsedFenced.token == "sync_fence_123456")
        #expect(parsedFenced.mcpToken == "mcp_fence_654321")
        #expect(AgentEndpointParser.looksLikeClientConfig(fencedThreeLine))

        let fencedTwoLineBare = """
        ```
        https://chaox.example.com
        bare-fenced-token-99
        ```
        """
        let parsedBareFence = AgentEndpointParser.parse(fencedTwoLineBare)
        #expect(parsedBareFence.url == "https://chaox.example.com")
        #expect(parsedBareFence.token == "bare-fenced-token-99")
        #expect(AgentEndpointParser.looksLikeClientConfig(fencedTwoLineBare))

        let markdownChat = """
        - **URL**: `https://chaox.example.com`
        - **Sync Token**: `sync_md_abcdef12`
        - **MCP Token**: `mcp_md_98765432`
        """
        let parsedMD = AgentEndpointParser.parse(markdownChat)
        #expect(parsedMD.url == "https://chaox.example.com")
        #expect(parsedMD.token == "sync_md_abcdef12")
        #expect(parsedMD.mcpToken == "mcp_md_98765432")
        #expect(AgentEndpointParser.looksLikeClientConfig(markdownChat))

        let zhFullWidth = """
        - **\u{670D}\u{52A1}\u{7AEF}\u{5730}\u{5740}**\u{FF1A}`https://chaox.example.com`\u{FF0C}
        - **\u{540C}\u{6B65}\u{5BC6}\u{94A5}**\u{FF1A}`sync_zh_12345678`
        - **AI MCP \u{4EE4}\u{724C}**\u{FF1A}`mcp_zh_87654321`
        """
        let parsedZhFull = AgentEndpointParser.parse(zhFullWidth)
        #expect(parsedZhFull.url == "https://chaox.example.com")
        #expect(parsedZhFull.token == "sync_zh_12345678")
        #expect(parsedZhFull.mcpToken == "mcp_zh_87654321")
        #expect(AgentEndpointParser.looksLikeClientConfig(zhFullWidth))

        let fullWidthEquals = "URL\u{FF1D}https://chaox.example.com\nCHAOX_SYNC_TOKEN\u{FF1D}sync_eq_12345678\nCHAOX_MCP_TOKEN\u{FF1D}mcp_eq_87654321"
        let parsedEq = AgentEndpointParser.parse(fullWidthEquals)
        #expect(parsedEq.url == "https://chaox.example.com")
        #expect(parsedEq.token == "sync_eq_12345678")
        #expect(parsedEq.mcpToken == "mcp_eq_87654321")

        let zhSingleURL = AgentEndpointParser.reconcileFieldEdit(
            field: .url,
            newValue: "\u{670D}\u{52A1}\u{7AEF}\u{5730}\u{5740}\u{FF1A}`https://chaox.example.com`\u{3002}",
            currentURL: "",
            currentToken: "",
            canOverwriteOtherField: false
        )
        #expect(zhSingleURL.url == "https://chaox.example.com")
        #expect(zhSingleURL.didUpdateURL)
        #expect(zhSingleURL.didAutoRecognizeConfig)

        let backtickToken = AgentEndpointParser.parse("`tok_backtick_1234`")
        #expect(backtickToken.token == "tok_backtick_1234")

        let mcpIntoEmptySyncField = AgentEndpointParser.reconcileFieldEdit(
            field: .token,
            newValue: "MCP Token: `mcp_only_12345678`",
            currentURL: "",
            currentToken: "",
            currentMCPToken: "",
            canOverwriteOtherField: false
        )
        #expect(mcpIntoEmptySyncField.token.isEmpty)
        #expect(mcpIntoEmptySyncField.mcpToken == "mcp_only_12345678")
        #expect(mcpIntoEmptySyncField.didUpdateMCPToken)
        #expect(mcpIntoEmptySyncField.didAutoRecognizeConfig)

        #expect(!AgentEndpointParser.looksLikeClientConfig("https://chaox.example.com"))
        #expect(!AgentEndpointParser.looksLikeClientConfig("0123456789abcdef0123456789abcdef"))
        #expect(!AgentEndpointParser.looksLikeClientConfig("Connect to https://chaox.example.com please"))
        let placeholderSnippet = try #require(
            AgentEndpointParser.mcpConfigSnippet(
                for: "https://chaox.example.com",
                token: nil,
                tokenMode: .split
            )
        )
        #expect(!AgentEndpointParser.looksLikeClientConfig(placeholderSnippet))
    }

    @Test("AgentExchangeStatus computes attentionReceiptCount across full list filtered by attentionAcknowledgedAt")
    func computesAttentionReceiptCountAndIssue() {
        let base = Date(timeIntervalSince1970: 1_800_000_000)
        let statusWithErrorOnly = AgentExchangeStatus(
            isConfigured: true,
            lastError: "Timed out"
        )
        #expect(statusWithErrorOnly.attentionReceiptCount == 0)
        #expect(statusWithErrorOnly.hasAttentionIssue)

        // Receipts beyond index 6 still count until acknowledged.
        let statusWithLateFailure = AgentExchangeStatus(
            isConfigured: true,
            recentReceipts: [
                AgentReceipt(requestId: "1", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(60)),
                AgentReceipt(requestId: "2", app: .sx, operation: "op", status: .duplicate, processedAt: base.addingTimeInterval(50)),
                AgentReceipt(requestId: "3", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(40)),
                AgentReceipt(requestId: "4", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(30)),
                AgentReceipt(requestId: "5", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(20)),
                AgentReceipt(requestId: "6", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(10)),
                AgentReceipt(requestId: "7", app: .sx, operation: "op", status: .failed, processedAt: base),
            ],
            lastError: ""
        )
        #expect(statusWithLateFailure.attentionReceiptCount == 1)
        #expect(statusWithLateFailure.hasAttentionIssue)

        var acknowledgedLate = statusWithLateFailure
        acknowledgedLate.attentionAcknowledgedAt = base
        #expect(acknowledgedLate.attentionReceiptCount == 0)
        #expect(!acknowledgedLate.hasAttentionIssue)

        let statusWithMixedReceipts = AgentExchangeStatus(
            isConfigured: true,
            recentReceipts: [
                AgentReceipt(requestId: "1", app: .sx, operation: "op", status: .rejected, processedAt: base.addingTimeInterval(70)),
                AgentReceipt(requestId: "2", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(60)),
                AgentReceipt(requestId: "3", app: .sx, operation: "op", status: .failed, processedAt: base.addingTimeInterval(50)),
                AgentReceipt(requestId: "4", app: .sx, operation: "op", status: .duplicate, processedAt: base.addingTimeInterval(40)),
                AgentReceipt(requestId: "5", app: .sx, operation: "op", status: .applied, processedAt: base.addingTimeInterval(30)),
                AgentReceipt(requestId: "6", app: .sx, operation: "op", status: .rejected, processedAt: base.addingTimeInterval(20)),
                AgentReceipt(requestId: "7", app: .sx, operation: "op", status: .failed, processedAt: base.addingTimeInterval(10)),
            ]
        )
        #expect(statusWithMixedReceipts.attentionReceiptCount == 4)
        #expect(statusWithMixedReceipts.hasAttentionIssue)

        var partiallyAcknowledged = statusWithMixedReceipts
        partiallyAcknowledged.attentionAcknowledgedAt = base.addingTimeInterval(50)
        #expect(partiallyAcknowledged.attentionReceiptCount == 1)
        #expect(partiallyAcknowledged.hasAttentionIssue)
    }

    @Test("AgentSetupGuide renders localized prompts for SX, BX, and CSTEIX")
    func rendersLocalizedSetupGuides() {
        let enLocale = Locale(identifier: "en")
        let zhLocale = Locale(identifier: "zh-Hans")

        for (app, expectedName) in [
            (AgentAppID.sx, "SX (Spending X)"),
            (AgentAppID.bx, "BX (Body X)"),
            (AgentAppID.csteix, "CSTEIX"),
        ] {
            let enPrompt = AgentSetupGuide.prompt(for: app, locale: enLocale)
            let zhPrompt = AgentSetupGuide.prompt(for: app, locale: zhLocale)

            for prompt in [enPrompt, zhPrompt] {
                #expect(prompt.contains(expectedName))
                #expect(prompt.contains(AgentSetupGuide.repositoryURL))
                #expect(prompt.contains("cloudflare-worker"))
                #expect(prompt.contains("npx cf auth login"))
                #expect(prompt.contains("npm run config:import"))
                #expect(prompt.contains("npm run --silent release -- --check --json"))
                #expect(prompt.contains("npm run --silent release -- --json"))
                #expect(prompt.contains("npm run --silent setup -- --json"))
                #expect(prompt.contains("clientFile"))
                #expect(!prompt.contains("npx wrangler"))
                #expect(prompt.contains("server/"))
                #expect(prompt.contains("URL: https://"))
                #expect(prompt.contains("Token:"))
                #expect(prompt.contains("mcpServers"))
                #expect(prompt.contains("CHAOX_SYNC_TOKEN"))
                #expect(prompt.contains("CHAOX_MCP_TOKEN"))
                #expect(prompt.contains("chaox_get_briefing"))
            }

            #expect(enPrompt != zhPrompt)
            #expect(zhPrompt.contains("方案 A"))
            #expect(zhPrompt.contains("复制 App 客户端配置"))
            #expect(enPrompt.contains("Option A"))
            #expect(enPrompt.contains("Copy App Client Config"))
        }
    }

    @Test("AgentSetupGuide renders localized agent configuration guides without leaking sync token")
    func rendersLocalizedAgentConfigGuides() throws {
        let enLocale = Locale(identifier: "en")
        let zhLocale = Locale(identifier: "zh-Hans")

        for (app, expectedName) in [
            (AgentAppID.sx, "SX (Spending X)"),
            (AgentAppID.bx, "BX (Body X)"),
            (AgentAppID.csteix, "CSTEIX"),
        ] {
            let enGuide = try #require(
                AgentSetupGuide.agentConfigGuide(
                    for: app,
                    urlString: "https://agent.example.com",
                    token: "sync-secret-never-leak",
                    tokenMode: .split,
                    mcpToken: "mcp-secret-token-123",
                    locale: enLocale
                )
            )
            let zhGuide = try #require(
                AgentSetupGuide.agentConfigGuide(
                    for: app,
                    urlString: "https://agent.example.com",
                    token: "sync-secret-never-leak",
                    tokenMode: .split,
                    mcpToken: "mcp-secret-token-123",
                    locale: zhLocale
                )
            )

            for guide in [enGuide, zhGuide] {
                #expect(guide.contains(expectedName))
                #expect(guide.contains("https://agent.example.com/mcp"))
                #expect(guide.contains("Bearer mcp-secret-token-123"))
                #expect(!guide.contains("sync-secret-never-leak"))
                #expect(guide.contains("chaox_get_status"))
                #expect(guide.contains("chaox_get_briefing"))
                #expect(guide.contains("chaox://guide/skill"))
            }

            #expect(enGuide != zhGuide)
            #expect(enGuide.contains("copy this guide and send it to any AI assistant"))
            #expect(enGuide.contains("Copy App Client Config"))
            #expect(zhGuide.contains("\u{53EF}\u{76F4}\u{63A5}\u{590D}\u{5236}"))
            #expect(zhGuide.contains("\u{590D}\u{5236} App \u{5BA2}\u{6237}\u{7AEF}\u{914D}\u{7F6E}"))
        }

        let placeholderGuide = try #require(
            AgentSetupGuide.agentConfigGuide(
                for: .sx,
                urlString: "https://agent.example.com",
                token: "sync-secret-never-leak",
                tokenMode: .split,
                mcpToken: nil,
                locale: enLocale
            )
        )
        #expect(!placeholderGuide.contains("sync-secret-never-leak"))
        #expect(placeholderGuide.contains(AgentEndpointParser.splitMCPTokenPlaceholder))

        #expect(
            AgentSetupGuide.agentConfigGuide(
                for: .sx,
                urlString: "not-a-url",
                token: "tok",
                locale: enLocale
            ) == nil
        )
    }
}
