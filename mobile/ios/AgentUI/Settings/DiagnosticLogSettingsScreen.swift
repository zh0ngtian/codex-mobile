import SwiftUI

struct DiagnosticLogSettingsScreen: View {
    @Environment(AppPreferences.self) private var preferences
    @State private var enabled = DiagnosticLog.shared.enabled
    @State private var days: [String] = []
    @State private var loaded = false
    @State private var readFailed = false
    @State private var loadRevision = 0

    var body: some View {
        Form {
            Section {
                Toggle(isOn: $enabled) {
                    Text(preferences.text("记录诊断日志", "Record diagnostic logs"))
                }
                .accessibilityIdentifier("diagnostic-log.enabled")
            } footer: {
                Text(preferences.text("仅在本机记录关键诊断事件，每天一个文件。", "Stores key diagnostic events on this device, one file per day."))
            }
            Section(preferences.text("导出日志", "Export log")) {
                if readFailed {
                    Text(preferences.text("无法读取诊断日志", "Unable to read diagnostic logs"))
                    Button(preferences.text("重试", "Retry")) { loadRevision += 1 }
                } else if !loaded {
                    ProgressView()
                } else if days.isEmpty {
                    Text(preferences.text("暂无诊断日志", "No diagnostic logs yet")).foregroundStyle(.secondary)
                }
                ForEach(days, id: \.self) { day in
                    if let file = DiagnosticLog.shared.file(for: day) {
                        ShareLink(item: file) {
                            Label(day, systemImage: "square.and.arrow.up")
                        }
                        .accessibilityIdentifier("diagnostic-log.export.\(day)")
                    }
                }
            }
        }
        .navigationTitle(preferences.text("诊断日志", "Diagnostic Logs"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { SettingsCloseButton() }
        .onChange(of: enabled) { _, value in
            DiagnosticLog.shared.setEnabled(value)
            loadRevision += 1
        }
        .task(id: loadRevision) {
            do {
                let dates = try await DiagnosticLog.shared.days()
                guard !Task.isCancelled else { return }
                days = dates
                readFailed = false
            } catch {
                guard !Task.isCancelled else { return }
                readFailed = true
            }
            loaded = true
        }
    }
}
