import SwiftUI
import AppKit

extension Color {
    init(hex:Int) {self.init(.sRGB,red:Double(hex>>16)/255,green:Double((hex>>8)&255)/255,blue:Double(hex&255)/255,opacity:1)}
    static let ink=Color(hex:0x152039)
    static let subdued=Color(hex:0x586982)
    static let accentIO=Color(hex:0x245cef)
    static let canvas=Color(hex:0xf1f4fa)
}

struct ControlButton:ButtonStyle {
    var primary=false
    var danger=false
    @Environment(\.isEnabled) var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size:14,weight:.medium))
            .padding(.horizontal,15).frame(height:36)
            .foregroundStyle(primary ? Color.white : danger ? Color(hex:0xb83738) : .ink)
            .background(RoundedRectangle(cornerRadius:11).fill(primary ? Color.accentIO : danger ? Color(hex:0xffefee) : Color.white))
            .overlay(RoundedRectangle(cornerRadius:11).stroke(.black.opacity(0.05)))
            .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.68 : 1)
            .scaleEffect(configuration.isPressed ? 0.98:1)
    }
}
struct Hero:View {
    var online:Bool
    var name:String
    var body:some View {
        ZStack(alignment:.leading) {
            LinearGradient(colors:[Color(hex:0x0d2145),Color(hex:0x204da6),Color(hex:0x4287ff)],startPoint:.leading,endPoint:.trailing)
            Canvas {ctx,sz in
                for j in 0..<8 {
                    let r=Double(87+j*15)
                    ctx.stroke(Path(ellipseIn:CGRect(x:sz.width-70-r,y:sz.height*0.46-r,width:r*2,height:r*2)),with:.color(.white.opacity(0.08)),lineWidth:1)
                }
                ctx.translateBy(x:sz.width-120,y:sz.height/2+2)
                ctx.rotate(by:.degrees(-10))
                func stroke(_ p:Path,_ col:Color,_ w:Double){
                    ctx.stroke(p,with:.color(col),style:StrokeStyle(lineWidth:w,lineCap:.round,lineJoin:.round))
                }
                var arms=Path()
                arms.move(to:CGPoint(x:-92,y:-14))
                arms.addCurve(to:CGPoint(x:27,y:-40),control1:CGPoint(x:-67,y:-26),control2:CGPoint(x:12,y:-58))
                arms.move(to:CGPoint(x:64,y:-14))
                arms.addCurve(to:CGPoint(x:110,y:-41),control1:CGPoint(x:88,y:-35),control2:CGPoint(x:92,y:-55))
                stroke(arms,.ink,8)
                var bridge=Path()
                bridge.move(to:.init(x:-20,y:-6))
                bridge.addQuadCurve(to:.init(x:0,y:-6),control:.init(x:-11,y:-16))
                stroke(bridge,.ink,9)
                for i in 0...1 {
                    let x=i==0 ? -90.0:0.0
                    let w=i==0 ? 71.0:65.0
                    var p=Path()
                    p.move(to:CGPoint(x:x+10,y:-20))
                    p.addCurve(to:CGPoint(x:x+w-9,y:-21),control1:.init(x:x+19,y:-24),control2:.init(x:x+w-13,y:-24))
                    p.addQuadCurve(to:.init(x:x+w,y:-6),control:.init(x:x+w+1,y:-20))
                    p.addLine(to:.init(x:x+w-3,y:12))
                    p.addQuadCurve(to:.init(x:x+w-22,y:30),control:.init(x:x+w-4,y:29))
                    p.addLine(to:.init(x:x+26,y:30))
                    p.addQuadCurve(to:.init(x:x+5,y:14),control:.init(x:x+10,y:30))
                    p.addLine(to:.init(x:x,y:-6))
                    p.addQuadCurve(to:.init(x:x+10,y:-20),control:.init(x:x-3,y:-19))
                    ctx.fill(p,with:.linearGradient(Gradient(colors:[Color(hex:0xbbeafa),Color(hex:0x437ad7),Color(hex:0x214fae)]),startPoint:CGPoint(x:x,y:-20),endPoint:CGPoint(x:x+w,y:27)))
                    stroke(p,.ink,8)
                    stroke(p,Color(hex:0x9bceff).opacity(0.48),1.1)
                }
                var led=Path()
                led.move(to:.init(x:68,y:-17));led.addLine(to:.init(x:77,y:-25))
                stroke(led,Color(hex:0x64ffdc),3)
                for j in 0...4 {
                    var p=Path()
                    let y=[3.0,7,12,6,3][j],x=18.0+Double(j)*7
                    p.move(to:.init(x:x,y:4-y));p.addLine(to:.init(x:x,y:4+y))
                    stroke(p,Color(hex:0x79ffe2),3.2)
                }
            }
            VStack(alignment:.leading,spacing:9) {
                Text("Mac 桥接服务").font(.system(size:14,weight:.medium)).foregroundStyle(.white.opacity(0.8))
                HStack(spacing:10){
                    Circle().fill(online ? Color(hex:0x5ef2c1) : Color(hex:0xffce82)).frame(width:11,height:11)
                    Text(name).font(.system(size:27,weight:.semibold)).foregroundStyle(.white)
                }
            }.padding(.leading,23)
        }.frame(height:122).clipShape(RoundedRectangle(cornerRadius:19))
    }
}
struct DetailRow<Content:View>:View {
    let icon:String
    let label:String
    @ViewBuilder var content:()->Content
    var body:some View {
        HStack(spacing:11){
            Image(systemName:icon).foregroundStyle(Color.accentIO).font(.system(size:16,weight:.medium)).frame(width:22)
            Text(label).foregroundStyle(Color.ink).font(.system(size:14))
            Spacer(minLength:8)
            content().font(.system(size:14,weight:.medium)).foregroundStyle(Color.subdued)
        }.frame(height:45)
    }
}
struct Guide:View {
    @Environment(\.dismiss) var dismiss
    var body:some View {
        VStack(alignment:.leading,spacing:18) {
            Text("连接雷鸟 iO").font(.title.bold())
            ForEach(Array([
                ("1   安装小程序","手机和 Mac 接入同一私网。在「安装小程序」中生成下载码，用手机相机扫码。在雷鸟 AI 的 DevTool 中导入下载的 RPK。"),
                ("2   配对 Mac","在「手机配对」中显示配对码，用小程序里的「扫码配对」扫描并确认。配对后可查看和提交任务，请勿转发此码。"),
                ("3   日常使用","用「试头控」检查动作方向。语音稿倒计时结束会自动发送，左转波轮取消。关闭点头确认后，倒计时仍有效。"),
                ("4   后台运行","关闭控制台不会停止桥接。开启登录自启后，Mac 登录时会自动运行桥接。手动睡眠期间无法连接。")
            ].enumerated()),id:\.offset){ pair in
                VStack(alignment:.leading,spacing:5){
                    Text(pair.element.0).font(.headline)
                    Text(pair.element.1).foregroundStyle(Color.subdued).lineSpacing(3).fixedSize(horizontal:false,vertical:true)
                }
            }
            HStack {Spacer();Button("完成"){dismiss()}.buttonStyle(ControlButton(primary:true)).keyboardShortcut(.defaultAction)}
        }.padding(28).frame(width:470).foregroundStyle(Color.ink).background(.white).preferredColorScheme(.light)
    }
}
struct Console:View {
    @ObservedObject var model:PanelModel
    var pair:Bool {model.page==0}
    var s:Service.Snapshot {model.state}
    var buttonText:String {
        if model.preparing{return "取消生成"}
        if model.code != nil {return pair ? "隐藏配对码":"停止下载"}
        return pair ? "显示配对码":"生成下载码"
    }
    var body:some View {
        VStack(spacing:20) {
            HStack(spacing:12){
                Image(nsImage:NSApp.applicationIconImage).resizable().frame(width:52,height:52)
                Text("Codex iO").font(.system(size:25,weight:.bold))
                Spacer()
                Button {model.video()}label:{Label("头控演示",systemImage:"play.circle.fill")}.buttonStyle(ControlButton())
                Button {model.showHelp=true}label:{Label("使用说明",systemImage:"questionmark.circle")}.buttonStyle(ControlButton())
            }.padding(.horizontal,1)
            HStack(spacing:18){
                VStack(spacing:14){
                    Hero(online:s.online,name:model.ready ? s.name:"检查中")
                    VStack(spacing:0){
                        DetailRow(icon:"iphone",label:"手机连接"){
                            Text(!s.online ? "服务未就绪" : s.connections==0 ? "等待连接":"\(s.connections) 条连接")
                                .help("当前桥接端口的 TCP 连接数，含正在配对的连接")
                        }
                        Divider()
                        DetailRow(icon:"network",label:"私网地址"){Text(Service.endpoint).monospacedDigit().textSelection(.enabled)}
                        Divider()
                        DetailRow(icon:"waveform",label:"本地转写"){Text(s.voice ? "SenseVoice":"组件未就绪")}
                        Divider()
                        DetailRow(icon:"power",label:"登录时启动桥接"){
                            Toggle("登录时启动桥接",isOn:Binding(get:{s.autostart},set:{model.apply($0 ? .enable:.disable)}))
                                .labelsHidden().toggleStyle(.switch).controlSize(.small).disabled(!s.installed || model.busy)
                        }
                        Divider()
                        HStack(spacing:8){
                            Button{model.refresh()}label:{Image(systemName:"arrow.clockwise").frame(width:15)}.buttonStyle(ControlButton()).help("刷新状态")
                            Spacer()
                            Button{if s.loaded{model.askStop=true}else{model.apply(.start)}}label:{
                                Label(s.loaded ? "停止服务":"启动服务",systemImage:s.loaded ? "stop.fill":"play.fill")
                            }.buttonStyle(ControlButton(primary:!s.loaded,danger:s.loaded)).disabled(!s.installed || model.busy)
                        }.padding(.top,15)
                    }.padding(.horizontal,20).padding(.vertical,13).frame(maxHeight:.infinity).background(.white,in:RoundedRectangle(cornerRadius:19))
                }.frame(width:412)
                VStack(spacing:0) {
                    Picker("连接方式",selection:$model.page){
                        Text("手机配对").tag(0)
                        Text("安装小程序").tag(1)
                    }.pickerStyle(.segmented).labelsHidden().controlSize(.large).onChange(of:model.page){_,_ in model.hide()}
                    Spacer(minLength:6)
                    if let code=model.code {
                        Image(nsImage:code).resizable().interpolation(.none).aspectRatio(contentMode:.fit).frame(width:218,height:218)
                            .accessibilityLabel(pair ? "本机配对二维码":"小程序下载二维码")
                    } else {
                        ZStack{
                            Circle().fill(Color(hex:0xeff5ff)).frame(width:156,height:156)
                            Circle().stroke(Color(hex:0xd5e4ff),style:StrokeStyle(lineWidth:1,dash:[3,5])).frame(width:181,height:181)
                            if model.preparing{ProgressView()}
                            else{Image(systemName:pair ? "qrcode.viewfinder":"arrow.down.app").font(.system(size:70,weight:.light)).foregroundStyle(Color.accentIO)}
                        }.frame(height:205)
                    }
                    Spacer(minLength:4)
                    Text(pair ? "连接这台 Mac":"Codex iO Mac  "+Service.version).font(.system(size:18,weight:.semibold))
                    Text(model.warning.isEmpty ? (model.code == nil ?
                        (pair ? (s.online ? "打开小程序，点「扫码配对」":"启动桥接后即可配对手机") : "用手机相机扫码，在雷鸟 AI 中导入") :
                        (pair ? "小程序内扫码 · \(model.remaining) 秒后隐藏":"手机相机扫码 · \(model.remaining/60) 分 \(model.remaining%60) 秒后关闭")) : model.warning)
                        .font(.system(size:13)).monospacedDigit().multilineTextAlignment(.center).foregroundStyle(Color.subdued).frame(height:35)
                    Button{model.toggleCode()}label:{
                        Text(buttonText).frame(maxWidth:.infinity)
                    }.buttonStyle(ControlButton(primary:true)).disabled(pair && !s.online).padding(.top,6)
                }.padding(20).frame(width:332,height:410).background(.white,in:RoundedRectangle(cornerRadius:19))
            }.frame(height:410)
            HStack(spacing:7){
                Image(systemName:"lock.shield")
                Text(s.problem.isEmpty ? (model.code != nil && pair ? "配对码允许访问 Mac 上的任务，请勿分享。" : "仅限私网连接 · 关闭窗口后桥接继续运行") : s.problem)
                Spacer()
                Text("Mac 控制台  1.0").monospacedDigit()
            }.font(.system(size:12)).foregroundStyle(Color.subdued).padding(.horizontal,3)
        }.padding(.horizontal,26).padding(.top,37).padding(.bottom,20)
        .frame(width:814,height:580).foregroundStyle(Color.ink).background(Color.canvas.ignoresSafeArea())
        .tint(Color.accentIO).preferredColorScheme(.light)
        .sheet(isPresented:$model.showHelp){Guide()}
        .alert("停止 Mac 桥接服务？",isPresented:$model.askStop){
            Button("取消",role:.cancel){}
            Button("停止服务",role:.destructive){model.apply(.stop)}
        }message:{Text("手机将断开连接，桥接正在执行的任务可能中断。登录自启设置保持不变。")}
        .alert("操作未完成",isPresented:Binding(get:{!model.notice.isEmpty},set:{_ in model.notice=""})){
            Button("知道了"){model.notice=""}
        }message:{Text(model.notice)}
    }
}
