import SwiftUI
import WebKit

#if os(macOS)
import AppKit

// Puts the game's web view in the window (Mac).
struct GameView: NSViewRepresentable {
    @ObservedObject var game: WebGame

    // always the same web view, so the game isn't reloaded
    func makeNSView(context: Context) -> WKWebView { game.webView }
    // nothing to update: the game looks after its own screen
    func updateNSView(_ webView: WKWebView, context: Context) {}
}
#else
// Puts the game's web view on the screen (iPhone).
struct GameView: UIViewRepresentable {
    @ObservedObject var game: WebGame

    // always the same web view, so the game isn't reloaded
    func makeUIView(context: Context) -> WKWebView { game.webView }
    // nothing to update: the game looks after its own screen
    func updateUIView(_ webView: WKWebView, context: Context) {}
}
#endif

// Runs the game in a web view: loads it from the app's own files, reloads it if it crashes, opens links in the browser, and
// saves and opens backup files. Saved games are kept in the web view's own storage.
@MainActor
final class WebGame: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    // what the window shows: loading, why the game didn't load, or something that went wrong while saving or opening a file
    @Published var isLoading = false
    @Published var loadError: String?
    @Published var downloadError: String?
    // the copy of www/ inside the app
    private var bundledDirectory: URL? {
        Bundle.main.resourceURL?.appendingPathComponent("www", isDirectory: true)
    }
    // the temporary folder each download is written to
    private var downloadDirectories: [ObjectIdentifier: URL] = [:]
    // crash recovery: a reload is waiting for the app to be in front, reloads since the last calm spell, when the game last loaded
    private var recoveryPending = false
    private var recoveryAttempts = 0
    private var lastFinishedAt: TimeInterval?
    let webView: WKWebView

    // Sets up the web view and loads the game. window.awesomeNativeMac tells the game when it's in the Mac app.
    override init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        #if os(iOS)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        #else
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.awesomeNativeMac = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        #endif
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        #if os(macOS)
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidBecomeActive),
            name: NSApplication.didBecomeActiveNotification, object: nil
        )
        #else
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification, object: nil
        )
        #endif
        load()
    }

    // Loads the game with a clean slate: at launch, and for the Try again button.
    func load() {
        recoveryAttempts = 0
        recoveryPending = false
        loadGame()
    }

    #if os(macOS)
    // The Mac's Settings menu item: asks the game to show its Settings screen, or says why it can't right now.
    func openSettings() {
        webView.evaluateJavaScript("window.openNativeSettings()") { [weak self] result, error in
            if let error {
                self?.downloadError = "Could not open Settings: \(error.localizedDescription)"
            } else if (result as? Bool) != true {
                self?.downloadError = "Close any dialog or the art editor, or wait for the current activity to finish, then try Settings again."
            }
        }
    }
    #endif

    // Loads the game's page from the app, or shows an error if the files aren't there.
    private func loadGame() {
        loadError = nil
        guard let directory = bundledDirectory,
              FileManager.default.fileExists(atPath: directory.appendingPathComponent("index.html").path) else {
            isLoading = false
            loadError = "The offline game files are missing from the app. Rebuild with the www folder."
            return
        }
        isLoading = true
        webView.loadFileURL(directory.appendingPathComponent("index.html"), allowingReadAccessTo: directory)
    }

    // The game has loaded.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        lastFinishedAt = ProcessInfo.processInfo.systemUptime
    }

    // The game couldn't start loading.
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

    // The game stopped partway through loading.
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

    // The system stopped the web view, usually to free up memory. Reloads the game, now or when the app is next in front.
    // If it stops again within 30 seconds of loading, shows an error instead of reloading over and over.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NSLog("The game web content process terminated.")
        if let lastFinishedAt, ProcessInfo.processInfo.systemUptime - lastFinishedAt >= 30 {
            recoveryAttempts = 0
        }
        lastFinishedAt = nil
        guard recoveryAttempts == 0 else {
            recoveryPending = false
            isLoading = false
            loadError = "The game stopped unexpectedly. Try loading it again."
            return
        }
        recoveryAttempts += 1
        recoveryPending = true
        isLoading = true
        #if os(macOS)
        if NSApplication.shared.isActive {
            recoverIfNeeded()
        }
        #else
        if UIApplication.shared.applicationState == .active {
            recoverIfNeeded()
        }
        #endif
    }

    // The app is in front again: do a reload that was waiting for that.
    @objc private func appDidBecomeActive() {
        recoverIfNeeded()
    }

    // Reloads the game if it stopped and hasn't been reloaded yet.
    private func recoverIfNeeded() {
        guard recoveryPending else { return }
        recoveryPending = false
        NSLog("Reloading the game after web content termination.")
        loadGame()
    }

    // Shows why loading failed, unless it was only cancelled.
    private func showLoadError(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        isLoading = false
        loadError = error.localizedDescription
    }

    // Decides what a link may do: Back Up starts a download, the game's own files open here, and web links open in the browser.
    // Anything else is blocked.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.isFileURL, let directory = bundledDirectory,
           url.standardizedFileURL.path.hasPrefix(directory.standardizedFileURL.path + "/") {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if url.scheme == "https" || url.scheme == "http" {
                #if os(macOS)
                if !NSWorkspace.shared.open(url) {
                    downloadError = "Could not open the link in your browser."
                }
                #else
                UIApplication.shared.open(url)
                #endif
            }
        }
    }

    #if os(macOS)
    // The Mac's file picker, for Restore and custom art. (The iPhone brings its own.)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        guard let window = webView.window else {
            downloadError = "The file picker could not be opened."
            completionHandler(nil)
            return
        }
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }
    #endif

    // Downloads files that the web view can't show.
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    // A link became a download (Back Up): follow it here.
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    // A file that can't be shown became a download: follow it here.
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // Picks where a download goes: a new temporary folder of its own.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            downloadDirectories[ObjectIdentifier(download)] = directory
            let filename = URL(fileURLWithPath: suggestedFilename).lastPathComponent
            completionHandler(directory.appendingPathComponent(filename.isEmpty ? "download" : filename))
        } catch {
            downloadError = "Could not prepare the download: \(error.localizedDescription)"
            #if os(macOS)
            reportBackupSaved(false)
            #endif
            completionHandler(nil)
        }
    }

    // A download is ready: asks where to save it (Mac) or opens the share sheet (iPhone), then removes the temporary copy.
    // The Mac also tells the game whether it was saved.
    func downloadDidFinish(_ download: WKDownload) {
        guard let directory = downloadDirectories.removeValue(forKey: ObjectIdentifier(download)) else {
            downloadError = "The downloaded file could not be found."
            #if os(macOS)
            reportBackupSaved(false)
            #endif
            return
        }
        #if os(macOS)
        var savePanelPresented = false
        defer {
            if !savePanelPresented {
                removeTemporaryDownload(directory)
                reportBackupSaved(false)
            }
        }
        #endif
        do {
            guard let file = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first else {
                downloadError = "The downloaded file could not be found."
                return
            }
            #if os(macOS)
            guard let window = webView.window else {
                downloadError = "The downloaded file could not be presented."
                return
            }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = file.lastPathComponent
            savePanelPresented = true
            panel.beginSheetModal(for: window) { [weak self] response in
                defer {
                    do {
                        try FileManager.default.removeItem(at: directory)
                    } catch {
                        NSLog("Could not remove temporary download: %@", error.localizedDescription)
                    }
                }
                guard let self else { return }
                guard response == .OK, let destination = panel.url else {
                    self.reportBackupSaved(false)
                    return
                }
                do {
                    try Data(contentsOf: file).write(to: destination, options: .atomic)
                    self.reportBackupSaved(true)
                } catch {
                    self.downloadError = "Could not save the download: \(error.localizedDescription)"
                    self.reportBackupSaved(false)
                }
            }
            #else
            guard
                  let controller = webView.window?.rootViewController else {
                downloadError = "The downloaded file could not be presented."
                return
            }
            let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            share.popoverPresentationController?.sourceView = webView
            share.completionWithItemsHandler = { _, _, _, _ in
                do {
                    try FileManager.default.removeItem(at: directory)
                } catch {
                    NSLog("Could not remove temporary download: %@", error.localizedDescription)
                }
            }
            controller.present(share, animated: true)
            #endif
        } catch {
            downloadError = "Could not open the download: \(error.localizedDescription)"
        }
    }

    // A download failed: cleans up and says so.
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let directory = downloadDirectories.removeValue(forKey: ObjectIdentifier(download)) {
            do {
                try FileManager.default.removeItem(at: directory)
            } catch {
                NSLog("Could not remove failed download: %@", error.localizedDescription)
            }
        }
        downloadError = "Download failed: \(error.localizedDescription)"
        #if os(macOS)
        reportBackupSaved(false)
        #endif
    }

    #if os(macOS)
    // Tells the game whether the backup was saved, for the note under its Back Up button (window.onBackupSaved in game.js).
    private func reportBackupSaved(_ saved: Bool) {
        webView.evaluateJavaScript("window.onBackupSaved(\(saved))") { _, error in
            if let error {
                NSLog("Could not update backup status: %@", error.localizedDescription)
            }
        }
    }

    // Removes a download's temporary folder.
    private func removeTemporaryDownload(_ directory: URL) {
        do {
            try FileManager.default.removeItem(at: directory)
        } catch {
            NSLog("Could not remove temporary download: %@", error.localizedDescription)
        }
    }
    #endif
}
