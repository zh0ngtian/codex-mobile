import SwiftUI

extension ConversationMenuActions {
    static func sidechatActions(for conversationID: UUID, session: AppSession) -> [Action] {
        let contextID = session.nativeSnapshot.contextId
        return (session.nativeSnapshot.sidechatActions ?? []).map { action in
            Action(id: action.id, title: action.title ?? "Sidechat", symbol: sidechatSymbol(action.command?.name),
                   disabled: action.disabled == true, destructive: action.command?.name == "sidechat.close",
                   running: action.running == true, unread: action.isUnread == true) {
                guard session.selectedConversationID == conversationID,
                      session.nativeSnapshot.contextId == contextID,
                      let current = session.nativeSnapshot.sidechatActions?.first(where: { $0.id == action.id }),
                      current.disabled != true else { return }
                session.perform(current.command)
            }
        }
    }

    private static func sidechatSymbol(_ command: String?) -> String {
        switch command {
        case "sidechat.create": "plus.bubble"
        case "sidechat.return": "arrow.uturn.backward"
        case "sidechat.close": "xmark.bubble"
        default: "bubble.left.and.bubble.right"
        }
    }
}
