import AppKit
func rgb(_ n:Int)->NSColor { NSColor(srgbRed:CGFloat(n>>16)/255,green:CGFloat((n>>8)&255)/255,blue:CGFloat(n&255)/255,alpha:1)}
let base=URL(fileURLWithPath:CommandLine.arguments[1])
for size in [16,32,128,256,512] {
 for scale in [1,2] {
  let n=size*scale
  let b=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
  let g=NSGraphicsContext(bitmapImageRep:b)!
  NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current=g
  let c=g.cgContext
  c.scaleBy(x:Double(n)/1024,y:Double(n)/1024)
  let box=NSBezierPath(roundedRect:NSRect(x:82,y:82,width:860,height:860),xRadius:202,yRadius:202)
  NSGraphicsContext.saveGraphicsState()
  let sh=NSShadow();sh.shadowOffset=NSSize(width:0,height:-12);sh.shadowBlurRadius=24;sh.shadowColor=NSColor.black.withAlphaComponent(0.29);sh.set()
  rgb(0x163a80).setFill();box.fill();NSGraphicsContext.restoreGraphicsState()
  NSGradient(starting:rgb(0x162858),ending:rgb(0x347bff))!.draw(in:box,angle:60)
  NSColor.white.withAlphaComponent(0.29).setStroke();box.lineWidth=4;box.stroke()
  func stroke(_ path:NSBezierPath,_ w:Double,_ col:NSColor){
    path.lineWidth=w;path.lineJoinStyle = .round;path.lineCapStyle = .round;col.setStroke();path.stroke()
  }
  let bridge=NSBezierPath();bridge.move(to:.init(x:442,y:532));bridge.curve(to:.init(x:582,y:532),controlPoint1:.init(x:483,y:583),controlPoint2:.init(x:541,y:583));stroke(bridge,51,.white)
  for x in [184,582] {
    let frame=NSBezierPath(roundedRect:NSRect(x:x,y:375,width:258,height:239),xRadius:83,yRadius:83)
    NSColor.white.withAlphaComponent(0.08).setFill();frame.fill();stroke(frame,54,.white)
  }
  let trace=NSBezierPath()
  for (i,v) in [0,38,0,59,0,47,0].enumerated() {
    let x=CGFloat(618+i*31),y=CGFloat(v)
    if v>0 {trace.move(to:.init(x:x,y:495-y));trace.line(to:.init(x:x,y:495+y))}
  }
  stroke(trace,30,rgb(0x64f6d2))
  NSGraphicsContext.restoreGraphicsState()
  let f="icon_\(size)x\(size)"+(scale==2 ? "@2x":"")+".png"
  try b.representation(using:.png,properties:[:])!.write(to:base.appendingPathComponent(f))
 }
}
