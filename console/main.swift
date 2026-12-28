import Cocoa
import SwiftUI
import CoreImage

func verifyConsole() throws {
    let state = Service.inspect()
    print("installed", state.installed, "online", state.online, "voice", state.voice, "connections", state.connections)
    let share = PackageShare()
    try share.start(host:state.host)
    defer { share.close() }
    func decode(_ data: Data) -> String? {
        guard let frame = CIImage(data:data), let reader = CIDetector(ofType:CIDetectorTypeQRCode, context:nil, options:[CIDetectorAccuracy:CIDetectorAccuracyHigh]) else {return nil}
        return (reader.features(in:frame).first as? CIQRCodeFeature)?.messageString
    }
    let pair = decode(try Data(contentsOf:Service.code))
    print("pair readable",pair?.hasPrefix("wss://"+state.endpoint+"/codex|") == true)
    guard let url = decode(share.read()).flatMap(URL.init(string:)), url.host == state.host, url.scheme == "http", url.lastPathComponent == Service.package,
          try Data(contentsOf:url) == Data(contentsOf:Service.resource(Service.package)), pair?.hasPrefix("wss://"+state.endpoint+"/codex|") == true else {throw CocoaError(.fileReadCorruptFile)}
    print("QR and signed package verified")
}

@MainActor final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let model = PanelModel()
    var window: NSWindow!
    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let commands = NSMenu()
        let item = NSMenuItem(); menu.addItem(item); item.submenu = commands
        commands.addItem(withTitle:"关闭窗口",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        commands.addItem(withTitle:"退出 Codex iO",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        NSApp.mainMenu = menu
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:814,height:580), styleMask:[.titled,.closable,.miniaturizable,.fullSizeContentView], backing:.buffered, defer:false)
        window.title = "Codex iO"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.delegate = self
        window.isReleasedWhenClosed = false
        let view = NSHostingView(rootView:Console(model:model))
        window.contentView = view
        window.center()
        model.startMonitoring()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
    }
    func windowWillClose(_ notification: Notification) { model.hide() }
    func windowDidMiniaturize(_ notification: Notification) { model.hide() }
    func applicationWillHide(_ notification: Notification) { model.hide() }
    func applicationWillTerminate(_ notification: Notification) { model.hide() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
if CommandLine.arguments.contains("--check") {
    do {try verifyConsole();exit(0)} catch { print("Console check failed");exit(1) }
}
MainActor.assumeIsolated {
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
withExtendedLifetime(delegate) { app.run() }
}
