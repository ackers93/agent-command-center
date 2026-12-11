import AppKit
import Darwin
import Foundation

enum LaunchError: LocalizedError {
    case missingBuild, missingNode, portInUse(UInt16), runnerFailed(URL), browserFailed

    var errorDescription: String? {
        switch self {
        case .missingBuild:
            return "Keep Agent Dashboard.app in its project folder and make sure the dashboard has been built."
        case .missingNode:
            return "Agent Dashboard needs Node.js 24 or newer. The launcher checked your PATH, Homebrew, and nvm."
        case .portInUse(let port):
            return "Port \(port) is occupied, but the dashboard did not respond there."
        case .runnerFailed(let log):
            return "The dashboard could not start. Startup details are in \(log.path)."
        case .browserFailed:
            return "The runner is ready. Open 127.0.0.1 in your browser using the dashboard’s port."
        }
    }
}

@main
struct Launcher {
    @MainActor
    static func main() async {
        if CommandLine.arguments.dropFirst().first == "--choose-folder" {
            chooseFolder(startingAt: CommandLine.arguments.dropFirst(2).first, exchange: CommandLine.arguments.dropFirst(3).first)
            return
        }
        do {
            let address = try await launchDashboard()
            guard NSWorkspace.shared.open(address) else { throw LaunchError.browserFailed }
        } catch {
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            application.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = "Agent Dashboard"
            alert.informativeText = error.localizedDescription
            alert.alertStyle = .warning
            alert.runModal()
        }
    }

    @MainActor
    private static func chooseFolder(startingAt directory: String?, exchange: String?) {
        let application = NSApplication.shared
        let picker = FolderPicker(directory: directory, exchange: exchange)
        application.setActivationPolicy(.regular)
        application.delegate = picker
        withExtendedLifetime(picker) { application.run() }
    }

    private static func launchDashboard() async throws -> URL {
        let project = Bundle.main.bundleURL.deletingLastPathComponent()
        let files = FileManager.default
        let server = project.appendingPathComponent("server/index.ts")
        let index = project.appendingPathComponent("dist/index.html")
        guard files.isReadableFile(atPath: server.path), files.isReadableFile(atPath: index.path),
              files.fileExists(atPath: project.appendingPathComponent("node_modules/fastify/package.json").path) else {
            throw LaunchError.missingBuild
        }

        let environment = ProcessInfo.processInfo.environment
        let port = environment["VILLAGE_PORT"].flatMap(UInt16.init).flatMap { $0 == 0 ? nil : $0 } ?? 4317
        let address = URL(string: "http://127.0.0.1:\(port)/")!
        let stateURL = address.appendingPathComponent("api/state")
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 1
        config.timeoutIntervalForResource = 1
        config.connectionProxyDictionary = [:]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }

        if await isDashboardReady(at: stateURL, using: session) { return address }

        let data = project.appendingPathComponent(".local", isDirectory: true)
        try files.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let logURL = data.appendingPathComponent("launcher.log")
        let lockPath = data.appendingPathComponent("launcher.lock").path
        let lock = Darwin.open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard lock >= 0 else { throw LaunchError.runnerFailed(logURL) }
        defer { Darwin.close(lock) }

        if flock(lock, LOCK_EX | LOCK_NB) != 0 {
            if await waitForDashboard(at: stateURL, using: session) { return address }
            throw LaunchError.runnerFailed(logURL)
        }

        if portIsListening(port) {
            if await waitForDashboard(at: stateURL, using: session, attempts: 5) { return address }
            throw LaunchError.portInUse(port)
        }

        guard let node = nodeExecutable(environment: environment) else { throw LaunchError.missingNode }
        let descriptor = Darwin.open(logURL.path, O_CREAT | O_WRONLY | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { throw LaunchError.runnerFailed(logURL) }
        let log = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? log.close() }

        let runner = Process()
        runner.executableURL = node
        runner.arguments = [server.path]
        runner.currentDirectoryURL = project
        var runnerEnvironment = environment
        runnerEnvironment["VILLAGE_PORT"] = String(port)
        runnerEnvironment["PATH"] = [
            node.deletingLastPathComponent().path,
            environment["PATH"] ?? "",
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        ].joined(separator: ":")
        runner.environment = runnerEnvironment
        runner.standardInput = FileHandle.nullDevice
        runner.standardOutput = log
        runner.standardError = log
        try runner.run()

        if await waitForDashboard(at: stateURL, using: session, runner: runner) { return address }
        if runner.isRunning { runner.terminate() }
        throw LaunchError.runnerFailed(logURL)
    }

    private static func waitForDashboard(at url: URL, using session: URLSession,
                                         attempts: Int = 32, runner: Process? = nil) async -> Bool {
        for _ in 0..<attempts {
            if await isDashboardReady(at: url, using: session) { return true }
            if runner?.isRunning == false { return false }
            try? await Task.sleep(for: .milliseconds(300))
        }
        return false
    }

    private static func isDashboardReady(at url: URL, using session: URLSession) async -> Bool {
        guard let (data, response) = try? await session.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let state = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
        return state["runs"] is [Any] && state["projects"] is [Any]
            && state["mcps"] is [Any] && state["providers"] is [String: Any]
    }

    private static func portIsListening(_ port: UInt16) -> Bool {
        let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard socket >= 0 else { return true }
        defer { Darwin.close(socket) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        return withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }

    private static func nodeExecutable(environment: [String: String]) -> URL? {
        let files = FileManager.default
        let home = files.homeDirectoryForCurrentUser
        var candidates = (environment["PATH"] ?? "").split(separator: ":")
            .filter { $0.hasPrefix("/") }.map { URL(fileURLWithPath: String($0)).appendingPathComponent("node") }
        candidates += [
            URL(fileURLWithPath: "/opt/homebrew/bin/node"),
            URL(fileURLWithPath: "/usr/local/bin/node"),
            home.appendingPathComponent(".volta/bin/node"),
        ]
        let nvm = home.appendingPathComponent(".nvm/versions/node")
        let versions = (try? files.contentsOfDirectory(atPath: nvm.path)) ?? []
        candidates += versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            .map { nvm.appendingPathComponent($0).appendingPathComponent("bin/node") }

        var seen = Set<URL>()
        for candidate in candidates where seen.insert(candidate).inserted && files.isExecutableFile(atPath: candidate.path) {
            let version = Process()
            let output = Pipe()
            version.executableURL = candidate
            version.arguments = ["--version"]
            version.standardOutput = output
            version.standardError = FileHandle.nullDevice
            guard (try? version.run()) != nil else { continue }
            version.waitUntilExit()
            let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            let major = Int(text.dropFirst().prefix(while: { $0.isNumber })) ?? 0
            if version.terminationStatus == 0 && major >= 24 { return candidate }
        }
        return nil
    }
}

@MainActor
private final class FolderPicker: NSObject, NSApplicationDelegate {
    private let directory: String?
    private let exchange: String?
    private var panel: NSOpenPanel?
    private var watcher: Timer?

    init(directory: String?, exchange: String?) {
        self.directory = directory
        self.exchange = exchange
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let picker = NSOpenPanel()
        picker.title = "Choose a project folder"
        picker.prompt = "Choose"
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        picker.canCreateDirectories = false
        picker.allowsMultipleSelection = false
        if let directory { picker.directoryURL = URL(fileURLWithPath: directory, isDirectory: true) }
        panel = picker

        if exchange != nil {
            let timer = Timer(timeInterval: 0.4, target: self, selector: #selector(checkRequest), userInfo: nil, repeats: true)
            RunLoop.main.add(timer, forMode: .common)
            watcher = timer
        }
        NSApp.activate(ignoringOtherApps: true)
        picker.begin { response in
            self.watcher?.invalidate()
            let path = response == .OK ? picker.url?.path : nil
            if let data = try? JSONEncoder().encode(path) {
                FileHandle.standardOutput.write(data)
            }
            NSApp.terminate(nil)
        }
    }

    @objc private func checkRequest() {
        if let exchange, !FileManager.default.fileExists(atPath: exchange) { panel?.cancel(nil) }
    }
}
