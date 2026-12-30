import SwiftUI

// The iPhone and Mac apps: a window around the web game in www/ (WebGame.swift runs the game itself).
@main
struct AwesomeSolitaireApp: App {
    @StateObject private var game = WebGame()
    #if os(macOS)
    @Environment(\.openWindow) private var openWindow
    #endif

    // The window. On the Mac it can be resized, and the app menu gets a Settings item (Command-comma).
    var body: some Scene {
        #if os(macOS)
        Window("Awesome Solitaire Mac", id: "game") {
            gameContent
                .frame(minWidth: 320, minHeight: 480)
        }
        .defaultSize(width: 560, height: 800)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") {
                    openWindow(id: "game")
                    game.openSettings()
                }
                .keyboardShortcut(",", modifiers: .command)
                .disabled(game.isLoading || game.loadError != nil)
            }
        }
        #else
        WindowGroup {
            gameContent
        }
        #endif
    }

    // The game, with a loading message, a load error with a Try again button, or an alert on top when needed.
    private var gameContent: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            #if os(macOS)
            GameView(game: game)
            #else
            GameView(game: game)
                .padding(.bottom, 24)
            #endif
            if game.isLoading {
                ProgressView("Loading the remake…")
                    .tint(.white)
                    .foregroundStyle(.white)
            }
            if let error = game.loadError {
                VStack(spacing: 16) {
                    Text("Couldn’t load the game").font(.headline)
                    Text(error).font(.subheadline).multilineTextAlignment(.center)
                    Button("Try again") { game.load() }
                        .buttonStyle(.borderedProminent)
                }
                .padding(24)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.black)
            }
        }
        .preferredColorScheme(.dark)
        .alert("Unable to complete", isPresented: Binding(
            get: { game.downloadError != nil },
            set: { if !$0 { game.downloadError = nil } }
        )) {
            Button("OK", role: .cancel) { game.downloadError = nil }
        } message: {
            Text(game.downloadError ?? "")
        }
    }
}
