import AppKit
import Foundation

private enum LaunchError: String, LocalizedError {
    case missingCLI = "The Codex CLI couldn't be found. Install it and try opening Codex Shared again."
    case missingApp = "Codex Desktop couldn't be found. Install it and try opening Codex Shared again."
    case daemon = "The local Codex App Server couldn't start."
    case socket = "The local Codex App Server didn't provide a usable connection."
    case open = "macOS couldn't open Codex Desktop in shared mode."

    var errorDescription: String? { rawValue }
}

@main
struct SharedCodex {
    private static let bundleID = "com.openai.codex"

    @MainActor
    static func main() async {
        do {
            if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first {
                let sameLaunch = UserDefaults.standard.object(forKey: "sharedCodexLaunchDate") as? Date
                if let launched = running.launchDate, launched == sameLaunch {
                    running.activate()
                } else if showAlert(
                    "Codex is already open",
                    "If you opened Codex normally, finish any active work, quit Codex, and double-click Codex Shared again.",
                    button: "Show Codex"
                ) == .alertFirstButtonReturn {
                    running.activate()
                }
                return
            }

            guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
                throw LaunchError.missingApp
            }
            var environment = ProcessInfo.processInfo.environment
            let home = FileManager.default.homeDirectoryForCurrentUser
            let path = [
                home.appendingPathComponent(".local/bin").path, environment["PATH"] ?? "",
                "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
            ].joined(separator: ":")
            environment["PATH"] = path
            let cli = path.split(separator: ":")
                .filter { $0.hasPrefix("/") }
                .map { URL(fileURLWithPath: String($0)).appendingPathComponent("codex") }
                .first { FileManager.default.isExecutableFile(atPath: $0.path) }
            guard let cli else { throw LaunchError.missingCLI }

            try await startDaemon(at: cli, environment: environment)
            let codexHome = environment["CODEX_HOME"].flatMap { $0.isEmpty ? nil : $0 }
                .map { URL(fileURLWithPath: $0) } ?? home.appendingPathComponent(".codex")
            let socket = codexHome.appendingPathComponent("app-server-control/app-server-control.sock")
                .resolvingSymlinksInPath()
            let socketType = try? FileManager.default.attributesOfItem(atPath: socket.path)[.type] as? FileAttributeType
            guard socketType == .typeSocket, socket.path.rangeOfCharacter(from: CharacterSet(charactersIn: "#?:%")) == nil else {
                throw LaunchError.socket
            }

            let configuration = NSWorkspace.OpenConfiguration()
            configuration.environment = [
                "CODEX_HOME": codexHome.path,
                "CODEX_APP_SERVER_FORCE_CLI": "0",
                "CODEX_APP_SERVER_WS_URL": "ws+unix://\(socket.path):/"
            ]
            let launched: NSRunningApplication
            do {
                launched = try await NSWorkspace.shared.openApplication(at: app, configuration: configuration)
            } catch {
                throw LaunchError.open
            }
            UserDefaults.standard.set(launched.launchDate, forKey: "sharedCodexLaunchDate")
        } catch {
            showAlert("Codex Shared", error.localizedDescription, button: "OK")
        }
    }

    private static func startDaemon(at cli: URL, environment: [String: String]) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let process = Process()
            process.executableURL = cli
            process.arguments = ["app-server", "daemon", "start"]
            process.environment = environment
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { finished in
                if finished.terminationStatus == 0 { continuation.resume() }
                else { continuation.resume(throwing: LaunchError.daemon) }
            }
            do { try process.run() }
            catch { continuation.resume(throwing: LaunchError.daemon) }
        }
    }

    @discardableResult
    @MainActor
    private static func showAlert(_ title: String, _ detail: String, button: String) -> NSApplication.ModalResponse {
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        application.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: button)
        return alert.runModal()
    }
}
