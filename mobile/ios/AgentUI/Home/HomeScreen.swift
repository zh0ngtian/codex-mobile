import SwiftUI

struct SidebarConversationList: View {
    @Environment(AppSession.self) private var session
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            if !session.pendingOtherDevices.isEmpty { pendingDevices }
            ForEach(pinned) { conversation in ChatListRow(conversation: conversation) }
            ForEach(visibleProjects, id: \.self) { name in ProjectRow(name: name) }
            if !ungroupedSearchResults.isEmpty {
                ForEach(ungroupedSearchResults) { conversation in ChatListRow(conversation: conversation) }
            }
            if session.hasMoreConversations && !session.searchText.isEmpty {
                Button(preferences.text("加载更多搜索结果", "Load more search results"), systemImage: "arrow.down") { session.loadMoreConversations() }
                    .font(AgentTheme.small).frame(minHeight: 38)
            }
            switch navigationState {
            case .loading:
                ProgressView(preferences.text("正在加载…", "Loading…"))
                    .tint(AgentTheme.ink.opacity(0.6))
                    .font(AgentTheme.small).frame(maxWidth: .infinity, minHeight: 44)
                    .accessibilityIdentifier("sidebar.loading")
            case .failed(let error):
                VStack(alignment: .leading, spacing: 7) {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
                    Button(preferences.text("重试", "Retry"), systemImage: "arrow.clockwise") { session.retryNavigation() }
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("sidebar.retry")
                }
                .font(AgentTheme.small).padding(.vertical, 12)
            case .empty:
                VStack(alignment: .leading, spacing: 7) {
                    Image(systemName: session.searchText.isEmpty ? "bubble.left" : "magnifyingglass")
                        .font(.title3)
                    Text(session.searchText.isEmpty ? preferences.text("暂无会话", "No conversations") : preferences.text("没有匹配的会话", "No matches"))
                        .font(AgentTheme.body)
                        .accessibilityIdentifier("sidebar.empty")
                }
                .foregroundStyle(.secondary)
                .padding(.vertical, 18)
            case .populated: EmptyView()
            }
        }
    }

    private var navigationState: SidebarNavigationState {
        SidebarNavigationState(loading: session.navigationLoading, error: session.navigationError,
                               empty: pinned.isEmpty && visibleProjects.isEmpty && ungroupedSearchResults.isEmpty)
    }

    private var pinned: [Conversation] { session.visibleConversations.filter(\.isPinned) }
    private var ungroupedSearchResults: [Conversation] {
        guard !session.searchText.isEmpty else { return [] }
        return session.visibleConversations.filter { !$0.isPinned && $0.project == nil }
    }
    private var visibleProjects: [String] {
        if session.searchText.isEmpty { return session.scopedProjects }
        return session.scopedProjects.filter { session.projectDisplayName($0).localizedStandardContains(session.searchText) || !session.projectConversations($0).isEmpty }
    }

    private var pendingDevices: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(session.pendingOtherDevices) { device in
                Button {
                    session.selectListDevice(device.id)
                    session.sidebarVisible = true
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Label(device.name, systemImage: "hand.raised.fill")
                            .lineLimit(1)
                        Text(preferences.text("\(session.pendingCount(for: device.id)) 项待处理", "\(session.pendingCount(for: device.id)) pending"))
                    }
                    .font(AgentTheme.small)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(7)
                    .background(.orange.opacity(0.09), in: .rect(cornerRadius: 9))
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(preferences.text("查看 \(device.name) 的待处理请求", "View pending requests on \(device.name)"))
            }
        }
        .padding(.bottom, 7)
    }
}

struct SidebarActivitySummary: View {
    @Environment(AppSession.self) private var session
    @Environment(AppPreferences.self) private var preferences
    let conversations: [Conversation]

    var body: some View {
        HStack(spacing: 4) {
            if running {
                ProgressView().progressViewStyle(.circular).controlSize(.mini)
                    .tint(.secondary).frame(width: 12, height: 12).padding(.leading, 2)
            }
            if conversations.contains(where: { $0.sidechatUnread == true }) || (!running && unreadCount > 0) {
                UnreadIndicator(isUnread: true).frame(width: 12, height: 12)
            }
            if pendingCount > 0 {
                Text("\(pendingCount)")
                    .font(AgentTheme.sidebarDetail)
                    .foregroundStyle(.orange)
            }
        }
        .accessibilityLabel(preferences.text("\(pendingCount) 项待处理，\(unreadCount) 个未读", "\(pendingCount) pending, \(unreadCount) unread"))
    }

    private var running: Bool { conversations.contains { $0.phase == .running || $0.sidechatRunning == true } }
    private var unreadCount: Int { conversations.filter { $0.isUnread || $0.sidechatUnread == true }.count }
    private var pendingCount: Int {
        let ids = Set(conversations.map(\.id))
        return session.approvals.filter { ids.contains($0.conversationID) }.count + session.questions.filter { ids.contains($0.conversationID) }.count
    }
}
