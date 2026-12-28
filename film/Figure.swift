import Cocoa
import SceneKit
import simd
func color(_ h:Int,_ a:CGFloat=1)->NSColor { NSColor(srgbRed:CGFloat((h>>16)&255)/255,green:CGFloat((h>>8)&255)/255,blue:CGFloat(h&255)/255,alpha:a) }
typealias P=SIMD3<Double>
func vec(_ v:P)->SCNVector3 {SCNVector3(v.x,v.y,v.z)}
let pi=Double.pi
func rad(_ degrees:Double)->Double {degrees*pi/180}
func mat(_ hex:Int,_ shine:Double=0.1)->SCNMaterial {
 let m=SCNMaterial();m.lightingModel = .blinn;m.diffuse.contents=color(hex);m.specular.contents=NSColor(white:shine,alpha:1);m.shininess=0.27;m.isDoubleSided=true
 return m
}
@discardableResult func node(_ parent:SCNNode,_ geo:SCNGeometry?,_ m:SCNMaterial?,_ p:P = .zero)->SCNNode {
 let n=SCNNode(geometry:geo);if let m=m{geo?.materials=[m]};n.position=vec(p);parent.addChildNode(n);return n
}
@discardableResult func ball(_ parent:SCNNode,_ m:SCNMaterial,_ p:P,_ r:P,_ angle:Double=0)->SCNNode {
 let b=SCNSphere(radius:1);b.segmentCount=48;let n=node(parent,b,m,p);n.scale=vec(r);n.eulerAngles.z=angle;return n
}
func mesh(_ nx:Int,_ ny:Int,_ f:(Double,Double)->P)->SCNGeometry {
 var verts=[SCNVector3](),norms=[SCNVector3](),ids=[Int32]()
 for j in 0...ny {for i in 0...nx{
  let u=Double(i)/Double(nx),v=Double(j)/Double(ny)
  let du=f(u+0.0001,v)-f(u-0.0001,v)
  let dv=f(u,v+0.0001)-f(u,v-0.0001)
  let normal=simd_normalize(simd_cross(du,dv))
  verts.append(vec(f(u,v)));norms.append(vec(normal))
  if i<nx && j<ny{let a=Int32(j*(nx+1)+i),b=a+Int32(nx+1);ids += [a,a+1,b,b,a+1,b+1]}
 }}
 return SCNGeometry(sources:[SCNGeometrySource(vertices:verts),SCNGeometrySource(normals:norms)],elements:[SCNGeometryElement(indices:ids,primitiveType:.triangles)])
}
func tube(_ parent:SCNNode,_ m:SCNMaterial,_ radius:Double,_ fn:(Double)->P,_ count:Int=40) {
 let geo=mesh(12,count){u,v in
  let t=simd_normalize(fn(v+0.0001)-fn(v-0.0001))
  let a=simd_normalize(simd_cross(t,P(0,0,1)))
  let b=simd_cross(t,a)
  return fn(v)+(cos(2*pi*u)*a+sin(2*pi*u)*b)*radius
 }
 node(parent,geo,m)
 for z in [0.0,1.0]{ball(parent,m,fn(z),P(repeating:radius))}
}
func powS(_ a:Double,_ b:Double)->Double {copysign(pow(abs(a),b),a)}
final class Figure {
 let renderer=SCNRenderer(device:MTLCreateSystemDefaultDevice(),options:nil)
 let scene=SCNScene(),pivot=SCNNode(),camera=SCNNode()
 var eyes=[SCNNode]()
 init(){
  let root=scene.rootNode
  renderer.scene=scene
  renderer.autoenablesDefaultLighting=false
  scene.background.contents=NSColor.clear
  camera.camera=SCNCamera();camera.camera!.usesOrthographicProjection=true;camera.camera!.orthographicScale=2.53
  camera.position=SCNVector3(0,-0.28,9);root.addChildNode(camera);renderer.pointOfView=camera
  func light(_ pos:P,_ intensity:CGFloat,_ hex:Int,_ kind:SCNLight.LightType){
   let n=SCNNode();let l=SCNLight();l.type=kind;l.color=color(hex);l.intensity=intensity;n.light=l;n.position=vec(pos);root.addChildNode(n);n.look(at:SCNVector3Zero)
  }
  light(P(0,0,3),460,0xf4f7ff,.ambient)
  light(P(-4,6,6),830,0xfff4ea,.directional)
  light(P(4,2,2),270,0xb6daff,.directional)
  light(P(2,2,-4),920,0x94e4ff,.directional)
  root.addChildNode(pivot);pivot.position=SCNVector3(0,-0.59,-0.12)
  let h=node(pivot,nil,nil,P(0,0.59,0.12))
  let skin=mat(0xf0b287,0.05),ear=mat(0xd68d70,0.01),hair=mat(0x222b3b,0.095),ink=mat(0x152137,0.16),eye=mat(0x241c21,0.12),white=mat(0xfff8e9,0.06),shirt=mat(0x254fc1,0.03),lightBlue=mat(0x4975fa,0.08),darkBlue=mat(0x173583,0.02)
  let glow=mat(0x6effd9);glow.emission.contents=color(0x14b882)
  ball(root,shirt,P(0,-2.22,-0.16),P(1.88,0.93,0.84))
  ball(root,darkBlue,P(0,-1.51,0),P(0.694,0.269,0.617))
  ball(root,skin,P(0,-1.14,-0.09),P(0.484,0.78,0.48))
  node(root,mesh(90,16){u,v in
    let r=0.65+0.075*cos(pi*(v-0.4))
    return P(sin(u*2*pi)*r,-1.68+0.36*v-0.08*cos(u*2*pi),cos(u*2*pi)*r)
  },lightBlue)
  for s in [-1.0,1.0]{
    ball(h,skin,P(s*0.92,-0.055,0),P(0.157,0.272,0.14),-s*0.21)
    ball(h,ear,P(s*0.97,-0.04,0.093),P(0.075,0.157,0.056),-s*0.21)
  }
  func width(_ y:Double)->Double {
    let t=(y-0.05)/1.23
    return 0.943*pow(max(0.00001,1-pow(abs(t),2.55)),0.42)*(1-0.13*max(0,-y))
  }
  func depth(_ x:Double,_ y:Double)->Double {
    let w=width(y)
    let base=0.953*pow(max(0.000001,1-pow(abs((y-0.05)/1.23),2.55)),0.4)
    let a=abs(x/w)
    return base*pow(max(0.00001,1-pow(a,2.55)),1/2.55)
  }
  node(h,mesh(140,90){u,v in
    let y=0.05-1.229*cos(v*pi),a=2*pi*u
    let x=width(y)*sin(a), z=depth(x,y)
    let bump=0.045*exp(-pow((abs(x)-0.46)/0.26,2)-pow((y+0.27)/0.22,2))
    return P(x,y,cos(a)>0 ? z+bump : -z-0.065*abs(cos(a)))
  },skin)
  ball(h,skin,P(0,-0.149,0.913),P(0.121,0.245,0.137))
  ball(h,skin,P(0,-0.265,0.982),P(0.153,0.118,0.135))
  for s in [-1.0,1.0]{
    ball(h,ear,P(0.078*s,-0.334,1.061),P(0.033,0.015,0.022))
    let e=node(h,nil,nil,P(s*0.407,0.039,0.899));eyes.append(e)
    e.eulerAngles.y=s*0.27
    ball(e,white,P(0,0,0),P(0.15,0.083,0.046))
    ball(e,eye,P(-s*0.009,0.008,0.04),P(0.067,0.074,0.03))
    ball(e,white,P(-0.027,0.034,0.071),P(repeating:0.014))
    tube(h,hair,0.036,{t in
      let x=(0.225+0.385*t)*s, y=0.34+0.051*sin(t*pi)-0.014*t
      return P(x,y,depth(x,y)+0.012)
    })
  }
  tube(h,mat(0x874c48,0.025),0.018,{t in
    let x=0.39*(t-0.5), y = -0.56+0.048*pow(x/0.195,2)
    return P(x,y,depth(x,y)+0.013)
  })
  // Swept cap and separate sculpted locks.
  ball(h,hair,P(0,0.49,-0.19),P(1.005,0.98,1.01))
  for s in [-1.0,1.0] {
    ball(h,hair,P(s*0.88,0.47,0.188),P(0.126,0.52,0.32),s*0.115)
  }
  ball(h,hair,P(-0.22,0.964,0.56),P(0.844,0.392,0.43),0.315)
  ball(h,hair,P(0.573,0.887,0.481),P(0.461,0.344,0.412),-0.814)
  ball(h,hair,P(-0.18,1.186,0.25),P(0.78,0.298,0.484),0.18)
  let frame=mat(0x101d30,0.26)
  for s in [-1.0,1.0] {
    func rim(_ t:Double,_ scale:Double)->P {
      let a=t*2*pi, x=0.448+0.366*scale*powS(sin(a),0.56)
      let y=0.036+0.227*scale*powS(cos(a),0.64)
      return P(x*s,y,1.083-0.175*x*x)
    }
    tube(h,frame,0.04,{rim($0,1)},110)
    let glass=mat(0x76bedc,0.05);glass.transparency=0.135;glass.writesToDepthBuffer=false
    node(h,mesh(76,6){u,v in rim(u,v)},glass)
    let arm=node(h,SCNBox(width:0.094,height:0.114,length:1.19,chamferRadius:0.038),frame,P(s*0.915,0.141,0.39))
    arm.eulerAngles.y = -s*0.166
    ball(h,frame,P(s*0.819,0.154,0.958),P(0.073,0.062,0.064))
    ball(h,glow,P(s*0.834,0.16,1.011),P(0.029,0.014,0.011))
    let led=node(h,SCNBox(width:0.013,height:0.026,length:0.16,chamferRadius:0.006),glow,P(s*0.933,0.152,0.608));led.eulerAngles.y = -s*0.166
  }
  tube(h,frame,0.037,{t in P((t-0.5)*0.17,0.094+0.025*sin(pi*t),1.081)})
 }
 func frame(_ pitch:Double,_ yaw:Double,_ roll:Double,_ cameraAngle:Double,_ blink:Double,_ size:Double=960)->NSImage {
  SCNTransaction.begin();SCNTransaction.animationDuration=0
  pivot.eulerAngles=SCNVector3(rad(-pitch),rad(yaw),rad(roll))
  camera.position=SCNVector3(9*sin(rad(cameraAngle)),-0.28,9*cos(rad(cameraAngle)))
  camera.eulerAngles.y=rad(cameraAngle)
  for e in eyes {e.scale.y=1-blink*0.91}
  SCNTransaction.commit()
  return renderer.snapshot(atTime:0,with:CGSize(width:size,height:size),antialiasingMode:.multisampling4X)
 }
}
