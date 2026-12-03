import Foundation
import UIKit
import WebKit

@MainActor
final class DiagnosticLog {
    static let shared = DiagnosticLog()

    private let queue = DispatchQueue(label: "codex-mobile.diagnostic-log", qos: .utility)
    private let directory = URL.applicationSupportDirectory.appending(path: "DiagnosticLogs", directoryHint: .isDirectory)
    private let preference = "codexMobile.diagnosticLogEnabled"
    private let dayPattern = #/^\d{4}-\d{2}-\d{2}$/#
    private var lastRecorded: [String: TimeInterval] = [:]
    private let events: Set<String> = [
        "app_started", "web_runtime_error", "gateway_connected", "gateway_disconnected",
        "gateway_connection_failed", "gateway_initialize_failed",
        "remote_authorization_required", "remote_upstream_unavailable"
    ]

    var enabled: Bool { UserDefaults.standard.bool(forKey: preference) }

    func setEnabled(_ enabled: Bool) {
        guard enabled != self.enabled else { return }
        UserDefaults.standard.set(enabled, forKey: preference)
        lastRecorded.removeAll()
        if enabled { enqueue("recording_enabled") }
    }

    func record(_ event: String) {
        guard enabled, events.contains(event) else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let last = lastRecorded[event], now - last < 30 { return }
        lastRecorded[event] = now
        enqueue(event)
    }

    func days() async throws -> [String] {
        let directory = self.directory
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result {
                    let names: [String]
                    do {
                        names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
                    } catch let error as NSError where error.domain == NSCocoaErrorDomain
                        && (error.code == NSFileReadNoSuchFileError || error.code == NSFileNoSuchFileError) {
                        return []
                    }
                    return names.compactMap { name in
                        guard let match = name.wholeMatch(of: #/CodexMobile-(\d{4}-\d{2}-\d{2})\.txt/#) else { return nil }
                        return String(match.1)
                    }.sorted(by: >)
                })
            }
        }
    }

    func file(for day: String) -> URL? {
        guard day.wholeMatch(of: dayPattern) != nil else { return nil }
        return directory.appending(path: "CodexMobile-\(day).txt")
    }

    private func enqueue(_ event: String) {
        let date = Date()
        let zone = TimeZone.current
        let directory = self.directory
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
        queue.async {
            let formatter = ISO8601DateFormatter()
            formatter.timeZone = zone
            let timestamp = formatter.string(from: date)
            let day = String(timestamp.prefix(10))
            let file = directory.appending(path: "CodexMobile-\(day).txt")
            let entry = Data("\(timestamp) \(event)\n".utf8)
            do {
                let manager = FileManager.default
                if !manager.fileExists(atPath: directory.path) {
                    try manager.createDirectory(at: directory, withIntermediateDirectories: true)
                    var folder = directory
                    var values = URLResourceValues()
                    values.isExcludedFromBackup = true
                    try folder.setResourceValues(values)
                }
                if !manager.fileExists(atPath: file.path) {
                    try Data("Codex Mobile iOS \(version)\n".utf8).write(to: file, options: .atomic)
                }
                let handle = try FileHandle(forWritingTo: file)
                defer { try? handle.close() }
                let length = try handle.seekToEnd()
                if length + UInt64(entry.count) <= 64 * 1024 {
                    try handle.write(contentsOf: entry)
                }
            } catch {
                // Storage failures must not affect the application.
            }
        }
    }
}

final class DiagnosticLogBridge: NSObject, WKScriptMessageHandlerWithReply {
    static func configure(_ view: WKWebView) {
        view.configuration.userContentController.addScriptMessageHandler(
            DiagnosticLogBridge(), contentWorld: .page, name: "diagnosticLog"
        )
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.isFileURL,
              url.standardizedFileURL == Bundle.main.bundleURL.appending(path: "index.html").standardizedFileURL,
              let request = message.body as? [String: Any],
              let action = request["action"] as? String else {
            replyHandler(nil, "Invalid diagnostic log request")
            return
        }

        let log = DiagnosticLog.shared
        switch action {
        case "record":
            if let event = request["event"] as? String { log.record(event) }
            replyHandler(nil, nil)
        case "state", "enable":
            if action == "enable", let enabled = request["enabled"] as? Bool { log.setEnabled(enabled) }
            Task {
                do {
                    let days = try await log.days()
                    replyHandler(["enabled": log.enabled, "days": days], nil)
                } catch {
                    replyHandler(nil, "Unable to read diagnostic logs")
                }
            }
        case "export":
            guard let day = request["day"] as? String, let file = log.file(for: day),
                  let view = message.webView, let window = view.window,
                  var presenter = window.rootViewController else {
                replyHandler(nil, "Unable to export diagnostic log")
                return
            }
            Task {
                guard (try? await log.days())?.contains(day) == true else {
                    replyHandler(nil, "Unable to export diagnostic log")
                    return
                }
                while let presented = presenter.presentedViewController { presenter = presented }
                let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                share.popoverPresentationController?.sourceView = view
                share.popoverPresentationController?.sourceRect = view.bounds
                presenter.present(share, animated: true)
                replyHandler(nil, nil)
            }
        default:
            replyHandler(nil, "Invalid diagnostic log request")
        }
    }
}
