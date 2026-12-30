import SwiftUI
import WebKit

#if os(macOS)
import AppKit

struct GameView: NSViewRepresentable {
    @ObservedObject var game: WebGame

    func makeNSView(context: Context) -> WKWebView { game.webView }
    func updateNSView(_ webView: WKWebView, context: Context) {}
}
#else
struct GameView: UIViewRepresentable {
    @ObservedObject var game: WebGame

    func makeUIView(context: Context) -> WKWebView { game.webView }
    func updateUIView(_ webView: WKWebView, context: Context) {}
}
#endif

@MainActor
final class WebGame: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    @Published var isLoading = false
    @Published var loadError: String?
    @Published var downloadError: String?
    private var bundledDirectory: URL? {
        Bundle.main.resourceURL?.appendingPathComponent("www", isDirectory: true)
    }
    private var downloadDirectories: [ObjectIdentifier: URL] = [:]
    private var recoveryPending = false
    private var recoveryAttempts = 0
    private var lastFinishedAt: TimeInterval?
    let webView: WKWebView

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

    func load() {
        recoveryAttempts = 0
        recoveryPending = false
        loadGame()
    }

    #if os(macOS)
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

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        lastFinishedAt = ProcessInfo.processInfo.systemUptime
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showLoadError(error)
    }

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

    @objc private func appDidBecomeActive() {
        recoverIfNeeded()
    }

    private func recoverIfNeeded() {
        guard recoveryPending else { return }
        recoveryPending = false
        NSLog("Reloading the game after web content termination.")
        loadGame()
    }

    private func showLoadError(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        isLoading = false
        loadError = error.localizedDescription
    }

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

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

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
    private func reportBackupSaved(_ saved: Bool) {
        webView.evaluateJavaScript("window.onBackupSaved(\(saved))") { _, error in
            if let error {
                NSLog("Could not update backup status: %@", error.localizedDescription)
            }
        }
    }

    private func removeTemporaryDownload(_ directory: URL) {
        do {
            try FileManager.default.removeItem(at: directory)
        } catch {
            NSLog("Could not remove temporary download: %@", error.localizedDescription)
        }
    }
    #endif
}
