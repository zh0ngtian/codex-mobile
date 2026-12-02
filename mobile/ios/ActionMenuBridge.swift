import UIKit
import WebKit

/// 内置页面使用平级纵向系统菜单；外部网页不安装此桥。
@available(iOS 16.0, *)
final class CodexMobileActionMenuBridge: NSObject, WKScriptMessageHandler, UIAdaptivePresentationControllerDelegate {
    private weak var webView: WKWebView?
    private var requestID: String?
    private var menuButton: CodexMobileMenuButton?
    private var legacyMenu: UIAlertController?

    static func configure(_ webView: WKWebView) {
        let bridge = CodexMobileActionMenuBridge()
        bridge.webView = webView
        let controller = webView.configuration.userContentController
        controller.add(bridge, name: "actionMenu")
        controller.addUserScript(WKUserScript(source: """
        (() => {
          if (location.protocol !== 'file:' || window !== window.top) return;
          window.CodexMobileActionMenu = {
            show: request => window.webkit.messageHandlers.actionMenu.postMessage(JSON.parse(request)),
            dismiss: requestId => window.webkit.messageHandlers.actionMenu.postMessage({dismiss: requestId})
          };
        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.isFileURL,
              url.standardizedFileURL == Bundle.main.bundleURL.appendingPathComponent("index.html").standardizedFileURL,
              let body = message.body as? [String: Any], let webView else { return }
        if let dismiss = body["dismiss"] as? String {
            if dismiss == requestID { requestID = nil; dismissPresentation() }
            return
        }
        guard let id = body["requestId"] as? String,
              let entries = body["actions"] as? [[String: Any]], !entries.isEmpty, entries.count <= 12,
              let rect = body["anchor"] as? [String: Double],
              let x = rect["x"], let y = rect["y"], let width = rect["width"], let height = rect["height"],
              [x, y, width, height].allSatisfy({ $0.isFinite }) else { return }
        finish(actionID: nil)
        dismissPresentation()
        requestID = id
        let scale = webView.scrollView.zoomScale
        let anchor = CGRect(x: x * scale, y: y * scale, width: max(1, width * scale), height: max(1, height * scale))
            .intersection(webView.bounds)
        guard !anchor.isNull, !anchor.isEmpty else { finish(actionID: nil); return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if #available(iOS 17.4, *) {
            let icons = ["copy": "doc.on.doc", "rename": "pencil", "refresh": "arrow.clockwise", "archive": "archivebox", "pin": "pin"]
            let actions = entries.compactMap { entry -> UIAction? in
                guard entry["id"] is String, let title = entry["title"] as? String else { return nil }
                var attributes: UIMenuElement.Attributes = []
                if entry["disabled"] as? Bool == true { attributes.insert(.disabled) }
                if entry["destructive"] as? Bool == true { attributes.insert(.destructive) }
                let icon = entry["icon"] as? String ?? ""
                return UIAction(title: title, image: Self.actionImage(symbol: icons[icon] ?? icon,
                    running: entry["running"] as? Bool == true, unread: entry["isUnread"] as? Bool == true), attributes: attributes) { [weak self] _ in
                    self?.select(entry, requestID: id)
                }
            }
            guard !actions.isEmpty else { finish(actionID: nil); return }
            let button = CodexMobileMenuButton(frame: anchor)
            button.isAccessibilityElement = false
            button.showsMenuAsPrimaryAction = true
            // 置顶会改变会话位置；上下弹出都保持前端传入的动作顺序。
            button.preferredMenuElementOrder = .fixed
            // 根菜单直接包含动作，不包装子菜单；UIKit 按纵向列表呈现。
            button.menu = UIMenu(children: actions)
            button.onEnd = { [weak self, weak button] in
                guard let self, let button else { return }
                button.removeFromSuperview()
                guard self.menuButton === button else { return }
                self.menuButton = nil
                if self.requestID == id { self.finish(actionID: nil) }
            }
            menuButton = button
            webView.addSubview(button)
            button.performPrimaryAction()
        } else {
            presentLegacyMenu(entries, requestID: id, anchor: anchor, webView: webView)
        }
    }

    static func actionImage(symbol: String, running: Bool, unread: Bool) -> UIImage? {
        guard running || unread else { return UIImage(systemName: symbol) }
        guard running else { return UIImage(systemName: "circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 6)) }
        let spinner = UIImage(systemName: "progress.indicator")
        guard unread else { return spinner }
        return UIGraphicsImageRenderer(size: CGSize(width: 26, height: 16)).image { _ in
            spinner?.draw(in: CGRect(x: 0, y: 0, width: 16, height: 16))
            UIColor.label.setFill()
            UIBezierPath(ovalIn: CGRect(x: 20, y: 5, width: 6, height: 6)).fill()
        }.withRenderingMode(.alwaysTemplate)
    }

    private func presentLegacyMenu(_ entries: [[String: Any]], requestID id: String, anchor: CGRect, webView: WKWebView) {
        guard var presenter = webView.window?.rootViewController else { finish(actionID: nil); return }
        while let presented = presenter.presentedViewController { presenter = presented }
        let menu = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        menu.view.tintColor = .label
        for entry in entries {
            guard entry["id"] is String, let title = entry["title"] as? String else { continue }
            let action = UIAlertAction(title: title, style: entry["destructive"] as? Bool == true ? .destructive : .default) { [weak self] _ in
                self?.legacyMenu = nil
                self?.select(entry, requestID: id)
            }
            action.isEnabled = entry["disabled"] as? Bool != true
            menu.addAction(action)
        }
        menu.addAction(UIAlertAction(title: NSLocalizedString("取消", comment: "关闭操作菜单"), style: .cancel) { [weak self] _ in
            guard let self, self.requestID == id else { return }
            self.legacyMenu = nil
            self.finish(actionID: nil)
        })
        menu.popoverPresentationController?.sourceView = webView
        menu.popoverPresentationController?.sourceRect = anchor
        legacyMenu = menu
        presenter.present(menu, animated: true)
        menu.presentationController?.delegate = self
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === legacyMenu else { return }
        legacyMenu = nil
        finish(actionID: nil)
    }

    private func select(_ entry: [String: Any], requestID id: String) {
        guard requestID == id, entry["disabled"] as? Bool != true, let actionID = entry["id"] as? String else { return }
        if let text = entry["copyText"] as? String { UIPasteboard.general.string = text }
        finish(actionID: actionID)
    }

    private func dismissPresentation() {
        menuButton?.contextMenuInteraction?.dismissMenu()
        menuButton?.removeFromSuperview()
        menuButton = nil
        legacyMenu?.dismiss(animated: true)
        legacyMenu = nil
    }

    private func finish(actionID: String?) {
        guard let id = requestID else { return }
        requestID = nil
        let result: [String: Any] = ["requestId": id, "actionId": actionID ?? NSNull()]
        guard let data = try? JSONSerialization.data(withJSONObject: result),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('codex-mobile-action-menu', {detail: \(json)}));", completionHandler: nil)
    }
}

@available(iOS 16.0, *)
private final class CodexMobileMenuButton: UIButton {
    var onEnd: (() -> Void)?

    // 这个透明按钮只负责程序化弹出菜单和定位；会话行的触摸始终交给 WebView。
    // 即使 UIKit 的关闭动画尚未完成，也不能再次点击宿主而重开旧菜单。
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

    override func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
                                         animator: (any UIContextMenuInteractionAnimating)?) {
        super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
        if let animator { animator.addCompletion { [weak self] in self?.onEnd?() } }
        else { onEnd?() }
    }
}
