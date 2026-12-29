import Cocoa
import AVFoundation
import CoreVideo
import CoreGraphics
let W=1600,H=900,fps=30
let fig=Figure()
let navy=0x102443,blue=0x204fde,muted=0x475f7a,mint=0x28e2bc,white=0xffffff
let steps:[(String,String,String,String,String)]=[
 ("抬头亮灭屏","镜片显示","抬头，稍停一下","熄屏时按一下拨轮也能唤醒，不会录音。","抬头"),
 ("左歪头","切换任务","上一个任务","左耳靠近左肩，稍停一下再回正。","左歪"),
 ("右歪头","切换任务","下一个任务","右耳靠近右肩，保持姿势只切一次。","右歪"),
 ("右转脸","开始录音","亮屏时向右转，再回正","首次录音先看提示，按拨轮确认再说话。","右转"),
 ("左转脸","取消操作","向左转，再回正","录音时取消录音，看稿时取消发送。","左转"),
 ("点头停录","Mac 本地转写","停顿时，轻轻低头再回正","看到「点头 / 按下结束」再操作，只停录。","低头"),
 ("点头发送","核对语音稿","看清草稿后，点头回正","点头或按拨轮确认后才会发给电脑。","低头"),
 ("点头确认","手机设置","可在「眼镜」页关闭","关闭点头后，仍能按拨轮确认。","设置")]
let durations=[4.2,4.2,4.2,4.6,4.2,4.8,4.8,5.0]
let total=durations.reduce(0,+)
func smooth(_ t:Double)->Double {let x=min(1,max(0,t));return x*x*x*(x*(6*x-15)+10)}
func between(_ t:Double,_ a:Double,_ b:Double)->Double {smooth((t-a)/(b-a))}
func move(_ t:Double,_ start:Double,_ length:Double,_ pause:Double)->Double {
 between(t,start,start+length)-between(t,start+length+pause,start+2*length+pause)
}
func draw(_ c:CGContext,_ sec:Double) {
 var t=sec,i=0
 while i<7 && t>=durations[i] { t-=durations[i];i+=1 }
 let s=steps[i],d=durations[i]
 let fade=between(t,0,0.32)
 let local=min(1,t/d)
 let p:Double
 switch i {
 case 0:p=move(t,0.78,0.68,1.09)
 case 1,2:p=move(t,0.5,1.05,1.12)
 case 3,4:p=move(t,0.91,0.48,0.16)
 case 5,6:p=move(t,1.27,0.43,0.19)
 default:p=0
 }
 let size:[Double]=[19,15,15,28,28,10,10,0]
 let a=size[i]*p
 let pitch=i==0 ? a : (i==5 || i==6) ? -a : 0
 let roll=i==1 ? a : i==2 ? -a : 0
 let yaw=i==3 ? a : i==4 ? -a : 0
 let view=(i==0 || (i==5 || i==6)) ? 58.0 : (i==7 ? 13.0:0.0)
 let blink=move(t,0.35,0.075,0.025)+move(t,d-0.53,0.078,0.015)
 func fill(_ x:Double,_ y:Double,_ w:Double,_ h:Double,_ r:Double,_ k:Int,_ alpha:Double=1) {
  c.setFillColor(color(k,alpha).cgColor);c.addPath(CGPath(roundedRect:CGRect(x:x,y:y,width:w,height:h),cornerWidth:r,cornerHeight:r,transform:nil));c.fillPath()
 }
 func ellipse(_ x:Double,_ y:Double,_ w:Double,_ h:Double,_ k:Int,_ alpha:Double=1) {
  c.setFillColor(color(k,alpha).cgColor);c.fillEllipse(in:CGRect(x:x-w/2,y:y-h/2,width:w,height:h))
 }
 func line(_ pts:[CGPoint],_ k:Int,_ width:Double,_ alpha:Double=1,_ dash:Bool=false) {
  c.saveGState();c.setStrokeColor(color(k,alpha).cgColor);c.setLineWidth(width);c.setLineCap(.round);c.setLineJoin(.round)
  if dash{c.setLineDash(phase:0,lengths:[7,12])}
  c.addLines(between:pts);c.strokePath();c.restoreGState()
 }
 func text(_ str:String,_ x:Double,_ y:Double,_ sz:Double,_ col:Int,_ weight:Int=1,_ center:Bool=false,_ alpha:Double=1,_ mono:Bool=false){
  let f=mono ? NSFont.monospacedDigitSystemFont(ofSize:sz,weight:.semibold) : NSFont(name:weight==2 ? "PingFangSC-Semibold":weight==1 ? "PingFangSC-Medium":"PingFangSC-Regular",size:sz)!
  let at=NSAttributedString(string:str,attributes:[.font:f,.foregroundColor:color(col,alpha),.kern:0.25])
  let l=CTLineCreateWithAttributedString(at)
  c.saveGState();c.translateBy(x:x-(center ? CTLineGetTypographicBounds(l,nil,nil,nil)*0.5:0),y:y);c.scaleBy(x:1,y:-1);c.textMatrix = .identity;c.textPosition = .zero;CTLineDraw(l,c);c.restoreGState()
 }
 func arrow(_ fn:(Double)->CGPoint,_ col:Int,_ strength:Double){
  let pts=(0...52).map{fn(Double($0)/52)}
  let end=pts.last!,base=pts[48],angle=atan2(end.y-base.y,end.x-base.x)
  line(pts,col,8,strength)
  func wing(_ v:Double)->CGPoint{CGPoint(x:end.x-27*cos(angle+v),y:end.y-27*sin(angle+v))}
  line([wing(-0.63),end,wing(0.63)],col,8,strength)
 }
 c.saveGState();c.translateBy(x:0,y:CGFloat(H));c.scaleBy(x:1,y:-1)
 fill(0,0,1600,900,0,0xf4f7fc)
 let cx=1145.0,cy=457.0,rr=340.0
 ellipse(cx,cy,rr*2,rr*2,0xdceafa)
 c.saveGState()
 c.addEllipse(in:CGRect(x:cx-rr,y:cy-rr,width:rr*2,height:rr*2));c.clip()
 let grad=CGGradient(colorsSpace:CGColorSpaceCreateDeviceRGB(),colors:[color(0xe6f5fc).cgColor,color(0xb2daf8).cgColor] as CFArray,locations:[0,1])!
 c.drawLinearGradient(grad,start:CGPoint(x:cx-260,y:cy-320),end:CGPoint(x:cx+300,y:cy+340),options:[.drawsBeforeStartLocation,.drawsAfterEndLocation])
 for j in -5...5 {
   let r=Double(j)*68
   line([CGPoint(x:cx+r,y:80),CGPoint(x:cx+r,y:820)],white,1,0.5)
   line([CGPoint(x:780,y:cy+r),CGPoint(x:1510,y:cy+r)],white,1,0.5)
 }
 line([CGPoint(x:cx,y:118),CGPoint(x:cx,y:786)],blue,2,0.28,true)
 let im=fig.frame(pitch,yaw,roll,view,blink,1024)
 let frame=im.cgImage(forProposedRect:nil,context:nil,hints:nil)!
 c.saveGState();c.translateBy(x:cx-440,y:cy+465);c.scaleBy(x:1,y:-1)
 c.interpolationQuality = .high
 c.draw(frame,in:CGRect(x:0,y:0,width:880,height:880));c.restoreGState()
 c.restoreGState()
 let alpha=0.38+0.62*fade
 if i==5 || i==6 {
   let acted = t>=2.35
   fill(898,695,494,60,30,acted ? 0x036b5b:0x183260)
   let message = i==5 ? (acted ? "已停录，等待转写":"录音中，已说完一句") : (acted ? "已确认，发送中":"已出稿，核对内容")
   text(message,cx,736,27,white,1,true)
 }
 if i==1 || i==2 {
   let sign=i==1 ? -1.0:1.0
   arrow({u in let q=0.16+0.66*u;return CGPoint(x:cx+sign*325*sin(q),y:cy+8-325*cos(q))},blue,alpha)
   for side in [-1.0,1.0] {
    line([CGPoint(x:cx+side*205,y:cy-25-side*205*tan(rad(roll))),CGPoint(x:cx+side*261,y:cy-25-side*261*tan(rad(roll)))],blue,3,0.65,true)
   }
 } else if i==3 || i==4 {
   let sign=i==3 ? 1.0 : -1.0
   arrow({u in let q = -1.1+u*2.2;return CGPoint(x:cx+sign*255*sin(q),y:cy+168+60*cos(q))},blue,alpha)
 } else if i==0 || (i==5 || i==6) {
   arrow({u in let q=(i==0 ? u:1-u);return CGPoint(x:cx-264-32*sin(q*pi),y:cy+56-176*q)},blue,alpha)
 }
 // Header and segmented timeline
 fill(78,56,48,34,12,blue)
 ellipse(93,73,9,9,white);ellipse(111,73,9,9,white)
 text("Codex iO",142,87,34,navy,2)
 text("头控指南    /    0.2.40",355,86,29,muted,1)
 text("0"+String(i+1)+"   /   08",1409,86,26,navy,2,false,1,true)
 for j in 0..<8 {
  let x=79+Double(j)*181
  fill(x,838,170,7,3.5,0xd2ddec)
  if j<=i{fill(x,838,170*(j==i ? local:1),7,3.5,blue)}
 }
 let shift=(1-fade)*16
 fill(82,217+shift,9,33,4,blue)
 text(s.1,110,246+shift,31,blue,2)
 text(s.0,76,374+shift,93,navy,2)
 text(s.2,82,459+shift,46,navy,2)
 if i==7 {
  fill(82,520,475,91,20,white)
  text("点头确认",111,577,32,navy,1)
  let k=between(t,1.28,1.78)
  fill(429,538,100,55,27,k<0.5 ? 0x0baf88:0x95a5b8)
  ellipse(501-44*k,565.5,43,43,white)
  text(k<0.5 ? "开":"关",375,576,29,muted,1)
  text("关闭后，仍能按拨轮确认发送。",84,680,30,muted)
  text("六个方向的触发角度均可单独调整。",84,731,30,muted)
 } else {
  let num=Int(a.rounded())
  let label = i==0 ? "亮屏或熄屏" : i<3 ? "稍作停留" : i<5 ? "鼻尖转向" : "低头回正"
  fill(82,520,492,93,20,0xe0ebff)
  text(s.4,109,578,29,blue,1)
  text(String(num)+"°",192,582,45,blue,2,false,1,true)
  fill(292,545,2,42,1,0xacc6ef)
  text(label,321,578,29,navy,1)
  text(s.3,84,686,30,muted)
  text(i==0 || (i==5 || i==6) ? "侧面示意  /  角度以个人校准为准":"镜像示意  /  按佩戴者方向  /  角度可调",84,752,24,0x546b86,0)
 }
 if i==1 || i==2 || i==3 || i==4 {
   let dir=i==1 || i==4
   let dx=dir ? cx-305:cx+305
   ellipse(dx,cy,79,79,blue)
   text(dir ? "左":"右",dx,cy+12,34,white,2,true)
 }
 if i==7{
   fill(974,690,342,62,31,navy)
   text("先校准，再试头控",1145,732,28,white,1,true)
 }
 c.restoreGState()
}
let cs=CGColorSpace(name:CGColorSpace.sRGB)!
let bm=CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
if CommandLine.arguments.count==1{
 for t in [1.8,6.3,10.3,14.2,18.8,23.1,27.88,32.5,34.75]{
  let c=CGContext(data:nil,width:W,height:H,bitsPerComponent:8,bytesPerRow:W*4,space:cs,bitmapInfo:bm)!
  draw(c,t)
  let sm=CGContext(data:nil,width:960,height:540,bitsPerComponent:8,bytesPerRow:960*4,space:cs,bitmapInfo:bm)!
  sm.interpolationQuality = .high;sm.draw(c.makeImage()!,in:CGRect(x:0,y:0,width:960,height:540))
  try NSBitmapImageRep(cgImage:sm.makeImage()!).representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"test\(Int(t)).png"))
 }
 exit(0)
}
let output=URL(fileURLWithPath:CommandLine.arguments[1])
let writer=try AVAssetWriter(outputURL:output,fileType:.mp4)
let settings:[String:Any]=[AVVideoCodecKey:AVVideoCodecType.h264,AVVideoWidthKey:W,AVVideoHeightKey:H,AVVideoCompressionPropertiesKey:[AVVideoAverageBitRateKey:5800000,AVVideoExpectedSourceFrameRateKey:fps,AVVideoMaxKeyFrameIntervalKey:30]]
let input=AVAssetWriterInput(mediaType:.video,outputSettings:settings)
let adapt=AVAssetWriterInputPixelBufferAdaptor(assetWriterInput:input,sourcePixelBufferAttributes:[kCVPixelBufferPixelFormatTypeKey as String:kCVPixelFormatType_32BGRA,kCVPixelBufferWidthKey as String:W,kCVPixelBufferHeightKey as String:H,kCVPixelBufferIOSurfacePropertiesKey as String:[:] as [String:Any]])
writer.add(input);writer.shouldOptimizeForNetworkUse=true
writer.startWriting();writer.startSession(atSourceTime:.zero)
for idx in 0..<Int((total*Double(fps)).rounded()){
 autoreleasepool {
  while !input.isReadyForMoreMediaData && writer.status == .writing {Thread.sleep(forTimeInterval:0.003)}
  var buf:CVPixelBuffer?
  CVPixelBufferPoolCreatePixelBuffer(nil,adapt.pixelBufferPool!,&buf)
  let b=buf!;CVPixelBufferLockBaseAddress(b,[])
  let c=CGContext(data:CVPixelBufferGetBaseAddress(b),width:W,height:H,bitsPerComponent:8,bytesPerRow:CVPixelBufferGetBytesPerRow(b),space:cs,bitmapInfo:bm)!
  draw(c,Double(idx)/Double(fps))
  CVPixelBufferUnlockBaseAddress(b,[])
  if !adapt.append(b,withPresentationTime:CMTime(value:Int64(idx),timescale:30)){fatalError(String(describing:writer.error))}
  if idx%120==0 {print(idx);fflush(stdout)}
 }
}
input.markAsFinished()
let sem=DispatchSemaphore(value:0);writer.finishWriting{sem.signal()};sem.wait()
guard writer.status == .completed else { fatalError(String(describing:writer.error)) }
print("finished")
