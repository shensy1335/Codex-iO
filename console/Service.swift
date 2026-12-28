import Cocoa
import SwiftUI
import CryptoKit
import CoreImage

enum Service {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let root = home.appendingPathComponent("Library/Application Support/Codex-iO")
    static let label = "local.codexio.codex-io-mac"
    static let domain = "gui/\(getuid())"
    static let target = domain + "/" + label
    static let active = home.appendingPathComponent("Library/LaunchAgents/"+label+".plist")
    static let paused = root.appendingPathComponent(label+".plist.paused")
    static let code = root.appendingPathComponent(".bridge/phone-pair-7446.png")
    static func validHost(_ ip:String)->Bool {
        let pieces=ip.split(separator:".",omittingEmptySubsequences:false)
        let bytes=pieces.compactMap{UInt8($0)}
        guard pieces.count==4, bytes.count==4, bytes.map({String($0)}).joined(separator:".")==ip else{return false}
        return bytes[0]==10 || (bytes[0]==172 && (16...31).contains(bytes[1])) || (bytes[0]==192 && bytes[1]==168)
    }
    static let package = "Codex-iO-Mac-0.2.12.rpk"
    static let version = "0.2.12"
    static func resource(_ name:String)->URL { Bundle.main.resourceURL!.appendingPathComponent(name) }
    struct Snapshot: Equatable {
        var installed=false,loaded=false,online=false,autostart=false,voice=false
        var connections=0
        var host=""
        var endpoint:String {host.isEmpty ? "等待私网地址" : host+":7446"}
        var problem=""
        var name:String {
            if !problem.isEmpty {return "配置异常"}
            if !installed {return "未安装服务"}
            return online ? "运行中" : loaded ? "等待网络" : "已停止"
        }
    }
    static func exec(_ path:String,_ args:[String])->(Int32,String) {
        let p=Process(), pipe=Pipe()
        p.executableURL=URL(fileURLWithPath:path);p.arguments=args
        p.standardOutput=pipe;p.standardError=pipe;p.standardInput=FileHandle.nullDevice
        do {try p.run()} catch {return (-1,"")}
        let result=pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return (p.terminationStatus,String(decoding:result,as:UTF8.self))
    }
    static func configuration(_ url:URL)->Bool {
        guard let data=try? Data(contentsOf:url),let config=try? PropertyListSerialization.propertyList(from:data,format:nil) as? [String:Any],
            config["Label"] as? String == label,let args=config["ProgramArguments"] as? [String],
            args.starts(with:["/usr/bin/caffeinate","-i",root.path+"/node",root.path+"/bridge.mjs"]),
            args.contains("--follow"),args.contains("7446") else{return false}
        return true
    }
    static func inspect()->Snapshot {
        var s=Snapshot()
        let fm=FileManager.default
        let enabled=fm.fileExists(atPath:active.path),disabled=fm.fileExists(atPath:paused.path)
        s.autostart=enabled
        if enabled && disabled {s.problem="找到两份服务配置，请检查启动项";return s}
        guard enabled || disabled else{s.problem="未找到本机桥接服务";return s}
        guard configuration(enabled ? active : paused) else{s.problem="服务配置与本机不一致";return s}
        s.installed=true
        s.voice=["model.int8.onnx","recognize","tokens.txt","libsherpa-onnx-c-api.dylib","libonnxruntime.dylib"].allSatisfy{
            fm.isReadableFile(atPath:root.path+"/sensevoice/"+$0)
        }
        let (code,report)=exec("/bin/launchctl",["print",target])
        guard code==0 else{return s}
        guard report.contains(root.path+"/bridge.mjs") else{s.problem="已有其他同名服务";return s}
        s.loaded=true
        guard let row=report.split(separator:"\n").map({$0.trimmingCharacters(in:.whitespaces)}).first(where:{$0.hasPrefix("pid = ")}),
              let pid=Int(row.dropFirst(6)),pid>1 else{return s}
        let (_,sockets)=exec("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-iTCP:7446","-FpnT"])
        var address=""
        var peers=[String]()
        for line in sockets.split(separator:"\n"){
            if line.first=="n" {address=String(line.dropFirst())}
            if line=="TST=LISTEN" && address.hasSuffix(":7446") {
                let ip=String(address.dropLast(5))
                if validHost(ip) {s.host=ip;s.online=true}
            }
            if line=="TST=ESTABLISHED" {peers.append(address)}
        }
        s.connections=peers.filter{$0.hasPrefix(s.endpoint+"->")}.count
        return s
    }
    enum Action {case start,stop,enable,disable}
    static func change(_ action:Action)->String? {
        let s=inspect()
        guard s.installed && s.problem.isEmpty else{return "无法核实本机服务配置"}
        do {
            switch action {
            case .start:
                if !s.loaded {
                    let file=s.autostart ? active : paused
                    if exec("/bin/launchctl",["bootstrap",domain,file.path]).0 != 0 {return "启动失败，请检查用户启动项。"}
                }
            case .stop:
                if s.loaded && exec("/bin/launchctl",["bootout",target]).0 != 0 {return "停止未完成，请稍后重试。"}
            case .enable: if !s.autostart {try FileManager.default.moveItem(at:paused,to:active)}
            case .disable: if s.autostart {try FileManager.default.moveItem(at:active,to:paused)}
            }
        } catch {return "无法更改登录启动项，请检查文件权限。"}
        return nil
    }
}

final class PackageShare: @unchecked Sendable {
    private let task=Process(), channel=Pipe(), out=Pipe()
    func start(host:String) throws {
        guard Service.validHost(host) else {throw CocoaError(.fileReadCorruptFile)}
        task.executableURL=Service.root.appendingPathComponent("node")
        task.currentDirectoryURL=Service.root
        task.arguments=[Service.resource("share.cjs").path,host]
        task.standardInput=channel;task.standardOutput=out;task.standardError=FileHandle.nullDevice
        try task.run()
    }
    func read()->Data {
        let f=out.fileHandleForReading
        func exact(_ count:Int)->Data {
            var body=Data()
            while body.count<count {
                guard let d=try? f.read(upToCount:count-body.count),!d.isEmpty else{return Data()}
                body.append(d)
            }
            return body
        }
        let size=exact(4).reduce(0){($0<<8)+Int($1)}
        return (1...262144).contains(size) ? exact(size) : Data()
    }
    var running:Bool {task.isRunning}
    func close() {
        try? channel.fileHandleForWriting.close()
        if task.isRunning {task.terminate()}
    }
    deinit {close()}
}

@MainActor final class PanelModel:ObservableObject {
    @Published var state=Service.Snapshot()
    @Published var busy=false
    @Published var ready=false
    @Published var page=0
    @Published var code:NSImage?
    @Published var remaining=0
    @Published var preparing=false
    @Published var warning=""
    @Published var notice=""
    @Published var showHelp=false
    @Published var askStop=false
    private var deadline=Date.distantPast
    private var share:PackageShare?
    private var refreshing=false
    private var generation=0
    private var interval:Timer?
    private var ticks=0
    private var displayedStamp:Date?
    private let work=DispatchQueue(label:"local.codexio.codex-io.monitor",qos:.utility)
    func startMonitoring() {
        refresh()
        interval=Timer.scheduledTimer(withTimeInterval:1,repeats:true){[weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }
    func tick(){
        ticks+=1
        if ticks%3==0 {refresh()}
        if code != nil || preparing {
            remaining=max(0,Int(ceil(deadline.timeIntervalSinceNow)))
            if remaining==0 || (share != nil && share?.running != true) {hide()}
        }
    }
    func refresh() {
        if refreshing || busy {return}
        refreshing=true
        work.async {
            let s=Service.inspect()
            let stamp=(try? Service.code.resourceValues(forKeys:[.contentModificationDateKey]))?.contentModificationDate
            DispatchQueue.main.async {
                self.refreshing=false
                if self.busy{return}
                if self.state.host != s.host {self.hide()}
                self.state=s;self.ready=true
                if self.page==0 && self.code != nil && (!s.online || stamp != self.displayedStamp) { self.hide() }
            }
        }
    }
    func apply(_ action:Service.Action){
        guard !busy else{return}
        busy=true;warning=""
        if action == .stop {hide()}
        work.async {
            let error=Service.change(action)
            if action == .start {Thread.sleep(forTimeInterval:0.65)}
            let snapshot=Service.inspect()
            DispatchQueue.main.async {
                self.busy=false;self.state=snapshot
                if let error=error {self.notice=error}
            }
        }
    }
    func hide(){
        generation+=1
        code=nil;remaining=0;preparing=false;warning="";displayedStamp=nil
        share?.close();share=nil
    }
    func toggleCode(){
        if code != nil || preparing {hide();return}
        warning=""
        if page==0 {
            guard state.online,let image=NSImage(contentsOf:Service.code),image.isValid else{warning="配对码暂不可用，请检查服务。";return}
            displayedStamp=(try? Service.code.resourceValues(forKeys:[.contentModificationDateKey]))?.contentModificationDate
            code=image;deadline=Date().addingTimeInterval(90);remaining=90
        } else {
            let helper=PackageShare()
            do {try helper.start(host:state.host)}catch{warning="无法启动小程序下载，请检查运行目录。";return}
            preparing=true;share=helper
            generation+=1;let id=generation
            deadline=Date().addingTimeInterval(8)
            DispatchQueue.global(qos:.userInitiated).async {
                let data=helper.read()
                DispatchQueue.main.async {
                    guard self.generation==id else{return}
                    self.preparing=false
                    guard helper.running,let image=NSImage(data:data) else{
                        self.hide();self.warning="请检查 Mac 私网连接及安装包。";return
                    }
                    self.code=image;self.deadline=Date().addingTimeInterval(599);self.remaining=599
                }
            }
        }
    }
    func video(){
        let url=Service.resource("HeadGuide.mp4")
        if !NSWorkspace.shared.open(url) {notice="无法打开头控视频。"}
    }
}
