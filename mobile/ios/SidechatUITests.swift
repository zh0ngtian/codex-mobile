import XCTest

/// 对端预建测试主聊天和 Desktop origin 分支，收到手机新分支的首条回复后将它命名为 Mobile origin 并继续对话。
/// CODEX_SIDECHAT_MAIN_PINNED=1 直接从置顶打开验收主聊天。
@MainActor
final class SidechatUITests: XCTestCase {
    func testOfficialSidechatRoundTrip() throws {
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        func env(_ key: String) -> String? { environment[key] ?? environment["TEST_RUNNER_" + key] }
        guard let gateway = env("CODEX_TEST_GATEWAY"), let title = env("CODEX_SIDECHAT_MAIN_TITLE") else {
            throw XCTSkip("需指定验收网关及测试主聊天")
        }

        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--native-ui-live", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryL", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        defer { app.terminate() }

        func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }
        func reply(_ marker: String) -> XCUIElement {
            app.textViews.matching(NSPredicate(format: "identifier == 'assistant.selectable' AND value CONTAINS %@", marker)).firstMatch
        }
        let add = app.buttons["devices.addFirst"]
        if add.waitForExistence(timeout: 5) { add.tap() }
        let address = element("device.address")
        if address.exists {
            let name = element("device.name")
            name.tap(); name.typeText("Sidechat 验收")
            address.tap(); address.typeText(gateway)
            if env("CODEX_SIDECHAT_MODE") == "remote" {
                app.buttons["device.gatewayMode"].tap()
                app.buttons["远程模式"].tap()
            }
            element("device.testAndSave").tap()
            XCTAssertTrue(app.navigationBars["设备"].waitForExistence(timeout: 45), app.debugDescription)
        }
        if element("settings.close").exists { element("settings.close").tap() }
        if app.buttons["完成设备设置"].exists { app.buttons["完成设备设置"].tap() }

        func tapCenter(_ item: XCUIElement) {
            XCTAssertTrue(item.waitForExistence(timeout: 15), app.debugDescription)
            let frame = item.frame
            XCTAssertFalse(frame.isEmpty, app.debugDescription)
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
        }

        func openMain() {
            if app.buttons["sidechat.return"].isHittable { app.buttons["sidechat.return"].tap() }
            let searchButton = app.buttons["sidebar.search"]
            if !searchButton.isHittable { tapCenter(app.buttons["会话列表"]) }
            if env("CODEX_SIDECHAT_MAIN_PINNED") == "1" {
                tapCenter(app.buttons["sidebar.refreshTop"])
            } else {
                let search = element("sidebar.searchField")
                if !search.exists { tapCenter(searchButton) }
                XCTAssertTrue(search.waitForExistence(timeout: 8), app.debugDescription)
                let marker = "SIDECHAT_PARENT_READY"
                if search.value as? String != marker {
                    search.tap(); search.typeText(marker)
                }
            }
            let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'sidebar.conversation.' AND label BEGINSWITH %@", title)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 50), app.debugDescription)
            row.tap()
            XCTAssertTrue(reply("SIDECHAT_PARENT_READY").waitForExistence(timeout: 30), app.debugDescription)
        }

        func menu(_ title: String) {
            app.buttons["conversation.actions"].tap()
            let menu = app.collectionViews.firstMatch
            XCTAssertTrue(menu.waitForExistence(timeout: 8), app.debugDescription)
            let button = menu.buttons[title].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription)
            for _ in 0..<4 {
                if button.frame.maxY <= menu.frame.maxY - 4 { break }
                menu.swipeUp()
            }
            let visible = button.frame.intersection(menu.frame.insetBy(dx: 0, dy: 4))
            XCTAssertGreaterThan(visible.height, 20, app.debugDescription)
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: visible.midX, dy: visible.midY)).tap()
        }

        func send(_ marker: String) {
            let input = element("message-input")
            input.tap()
            input.typeText("Reply exactly \(marker). Do not use tools or change files.")
            app.buttons["composer.submit"].tap()
            XCTAssertTrue(reply(marker).waitForExistence(timeout: 75), app.debugDescription)
        }

        func archive() {
            menu("归档 Sidechat")
            let alert = app.alerts["确认操作"]
            XCTAssertTrue(alert.waitForExistence(timeout: 8), app.debugDescription)
            XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "聊天记录仍保留")).firstMatch.exists)
            alert.buttons["取消"].tap()
            XCTAssertTrue(app.buttons["sidechat.return"].isHittable)
            menu("归档 Sidechat")
            XCTAssertTrue(alert.waitForExistence(timeout: 8))
            alert.buttons["确认"].tap()
            XCTAssertTrue(reply("SIDECHAT_PARENT_READY").waitForExistence(timeout: 25), app.debugDescription)
        }

        openMain()
        menu("Desktop origin")
        XCTAssertTrue(reply("SIDECHAT_DESKTOP_BRANCH").waitForExistence(timeout: 35), app.debugDescription)
        XCTAssertFalse(reply("SIDECHAT_PARENT_READY").exists)
        send("SIDECHAT_PHONE_FROM_DESKTOP")
        app.buttons["sidechat.return"].tap()
        XCTAssertTrue(reply("SIDECHAT_PARENT_READY").waitForExistence(timeout: 25), app.debugDescription)

        menu("新建 Sidechat")
        XCTAssertTrue(app.buttons["sidechat.return"].waitForExistence(timeout: 30), app.debugDescription)
        XCTAssertTrue(element("sidechat.sharedDirectory").exists)
        XCTAssertFalse(reply("SIDECHAT_DESKTOP_BRANCH").exists)
        send("SIDECHAT_PHONE_BRANCH")
        XCTAssertTrue(reply("SIDECHAT_DESKTOP_ON_PHONE").waitForExistence(timeout: 90), app.debugDescription)

        app.terminate(); app.launch()
        openMain()
        menu("Mobile origin")
        XCTAssertTrue(reply("SIDECHAT_DESKTOP_ON_PHONE").waitForExistence(timeout: 30), app.debugDescription)
        archive()
        menu("Desktop origin")
        XCTAssertTrue(reply("SIDECHAT_PHONE_FROM_DESKTOP").waitForExistence(timeout: 30), app.debugDescription)
        archive()
    }
}
