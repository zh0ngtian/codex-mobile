import SwiftUI
import UIKit

struct ConversationMenuActions: View {
    @Environment(AppSession.self) private var session
    @Environment(AppPreferences.self) private var preferences
    let conversationID: UUID

    var body: some View {
        let actions = Self.actions(for: conversationID, session: session, preferences: preferences)
        if actions.conversation.isEmpty {
            buttons(actions.sidechat)
        } else {
            buttons(actions.conversation)
            if !actions.sidechat.isEmpty {
                Section("Sidechat") { buttons(actions.sidechat) }
            }
        }
    }

    @ViewBuilder
    private func buttons(_ actions: [Action]) -> some View {
        ForEach(actions) { action in
            Button(role: action.destructive ? .destructive : nil, action: action.perform) {
                Label { Text(action.title) } icon: {
                    if let image = action.image { Image(uiImage: image) }
                }
            }
            .disabled(action.disabled)
            .accessibilityIdentifier(action.id)
        }
    }

    struct Action: Identifiable {
        let id: String
        let title: String
        let symbol: String
        var disabled = false
        var destructive = false
        var running = false
        var unread = false
        let perform: () -> Void

        var image: UIImage? {
            CodexMobileActionMenuBridge.actionImage(symbol: symbol, running: running, unread: unread)
        }

        @MainActor
        func menuElement(select: @escaping (String) -> Void) -> UIAction {
            var attributes: UIMenuElement.Attributes = []
            if disabled { attributes.insert(.disabled) }
            if destructive { attributes.insert(.destructive) }
            return UIAction(title: title, image: image, identifier: UIAction.Identifier(id), attributes: attributes) { _ in
                select(id)
            }
        }
    }

    static func actions(for conversationID: UUID, session: AppSession, preferences: AppPreferences) -> (conversation: [Action], sidechat: [Action]) {
        let selected = session.selectedConversationID == conversationID
        let sidechat = selected ? sidechatActions(for: conversationID, session: session) : []
        if selected, session.nativeSnapshot.sidechatActive == true { return ([], sidechat) }
        guard let conversation = session.conversation(conversationID) else { return ([], []) }

        let busy = session.menuBusyID != nil
        let cannotModify = busy || !conversation.canModify
        return ([
            Action(id: conversation.isPinned ? "unpin" : "pin", title: conversation.isPinned ? preferences.text("取消置顶", "Unpin") : preferences.text("置顶", "Pin"),
                   symbol: conversation.isPinned ? "pin.slash" : "pin", disabled: busy) {
                session.togglePin(conversationID)
            },
            Action(id: "refresh", title: preferences.text("刷新", "Refresh"), symbol: "arrow.clockwise", disabled: busy) {
                Task { await session.refreshConversation(conversationID) }
            },
            Action(id: "duplicate", title: preferences.text("复制会话", "Duplicate conversation"), symbol: "plus.square.on.square", disabled: cannotModify) {
                session.clone(conversationID)
            },
            Action(id: "copy", title: preferences.text("复制会话 ID", "Copy conversation ID"), symbol: "number",
                   disabled: busy || session.rawConversationID(conversationID)?.isEmpty != false) {
                if ConversationIDClipboard.copy(session.rawConversationID(conversationID), write: Clipboard.copy) {
                    session.toast = preferences.text("已复制会话 ID", "Conversation ID copied")
                } else {
                    session.reportError(preferences.text("真实会话 ID 尚未就绪，请刷新后重试。", "The conversation ID is not ready. Refresh and try again."))
                }
            },
            Action(id: "rename", title: preferences.text("重命名", "Rename"), symbol: "pencil", disabled: cannotModify) {
                session.renameTargetID = conversationID
            },
            Action(id: "archive", title: preferences.text("归档", "Archive"), symbol: "archivebox", disabled: cannotModify, destructive: true) {
                if !session.archive(conversationID) { session.archiveTargetID = conversationID }
            },
        ], sidechat)
    }
}

/// 系统菜单每次打开时读取会话状态，滚动期间的快照更新不重建当前菜单。
struct ConversationMenuButton: UIViewRepresentable {
    @Environment(AppSession.self) private var session
    @Environment(AppPreferences.self) private var preferences
    let conversationID: UUID

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.tintColor = .label
        button.setImage(UIImage(systemName: "ellipsis", withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .regular)), for: .normal)
        button.accessibilityIdentifier = "conversation.actions"
        button.showsMenuAsPrimaryAction = true
        button.preferredMenuElementOrder = .fixed
        button.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak coordinator = context.coordinator] complete in
            complete(coordinator?.elements() ?? [])
        }])
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        button.accessibilityLabel = preferences.text("会话操作", "Conversation actions")
        context.coordinator.elements = { [session, preferences, conversationID] in
            let contextID = session.nativeSnapshot.contextId
            let isCurrent = {
                session.selectedConversationID == conversationID && session.nativeSnapshot.contextId == contextID
            }
            guard isCurrent() else { return [] }
            let actions = ConversationMenuActions.actions(for: conversationID, session: session, preferences: preferences)
            let select: (String) -> Void = { id in
                guard isCurrent() else { return }
                let current = ConversationMenuActions.actions(for: conversationID, session: session, preferences: preferences)
                guard let action = (current.conversation + current.sidechat).first(where: { $0.id == id }), !action.disabled else { return }
                action.perform()
            }
            let branches = actions.sidechat.map { $0.menuElement(select: select) }
            if actions.conversation.isEmpty { return branches }
            let ordinary = actions.conversation.map { $0.menuElement(select: select) }
            guard !branches.isEmpty else { return ordinary }
            return ordinary + [UIMenu(title: "Sidechat", options: .displayInline, children: branches)]
        }
    }

    final class Coordinator {
        var elements: () -> [UIMenuElement] = { [] }
    }
}
