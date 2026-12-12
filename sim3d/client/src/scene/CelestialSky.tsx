import { useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import { AmbientLight, BackSide, Color, DirectionalLight, Fog, Group, HemisphereLight, Points, PointsMaterial } from 'three'
import { computeCelestialState, hcmHourFloat, stepOrbitAngle, targetOrbitAngle } from './celestial'

export function NeutralLighting() {
  return <>
    <color attach="background" args={['#162430']} />
    <fog attach="fog" args={['#162430',33,65]} />
    <ambientLight intensity={0.72} />
    <hemisphereLight args={['#e4f5ff','#526272',1.5]} />
    <directionalLight castShadow position={[-7,14,8]} intensity={2.2} color="#fff4d9"
      shadow-mapSize-width={1024} shadow-mapSize-height={1024} shadow-bias={-0.0006}
      shadow-camera-left={-14} shadow-camera-right={14} shadow-camera-top={11} shadow-camera-bottom={-11} />
  </>
}

// Static positions in world space: no sprites, texture requests or per-star objects.
const starPositions = new Float32Array(72 * 3)
let seed = 719
function randomUnit() { seed = (Math.imul(seed,1664525) + 1013904223) >>> 0; return seed / 4294967296 }
for (let i = 0; i < starPositions.length; i += 3) {
  starPositions[i] = (randomUnit() - 0.5) * 31
  starPositions[i+1] = randomUnit() * 6.8 - 0.15
  starPositions[i+2] = -6.8 - randomUnit() * 2.4
}
const craters = [
  [-0.13,0.10,0.094], [0.115,-0.145,0.068], [0.13,0.13,0.043], [-0.17,-0.10,0.035],
] as const

function MovingSky({nowMs,animateSky}:{nowMs:number;animateSky:boolean}) {
  const target = useMemo(() => targetOrbitAngle(hcmHourFloat(nowMs)), [nowMs])
  const angle = useRef(target), drawn = useRef<number|null>(null)
  const sun=useRef<Group>(null), moon=useRef<Group>(null)
  const starField=useRef<Points>(null), starMat=useRef<PointsMaterial>(null)
  const key=useRef<DirectionalLight>(null), fill=useRef<AmbientLight>(null), hemi=useRef<HemisphereLight>(null)
  const background=useRef<Color>(null), fog=useRef<Fog>(null)
  useFrame(({camera},dt)=>{
    // The crater face stays readable when orbiting around the building.
    moon.current?.quaternion.copy(camera.quaternion)
    angle.current=stepOrbitAngle(angle.current,target,dt,animateSky)
    if(drawn.current===angle.current) return
    drawn.current=angle.current
    const s=computeCelestialState(angle.current)
    if(sun.current){sun.current.position.set(...s.sunPos);sun.current.visible=s.sunVisible && s.sunPos[1]>=-1.1}
    if(moon.current){moon.current.position.set(...s.moonPos);moon.current.visible=s.moonVisible && s.moonPos[1]>=-1.1}
    if(starField.current) starField.current.visible=s.starOpacity>0.05
    if(starMat.current) starMat.current.opacity=s.starOpacity
    if(key.current){key.current.position.set(...s.lightPos);key.current.color.set(s.lightColor);key.current.intensity=s.lightIntensity}
    if(fill.current) fill.current.intensity=s.ambientIntensity
    if(hemi.current){hemi.current.color.set(s.hemiSky);hemi.current.groundColor.set(s.hemiGround);hemi.current.intensity=s.hemiIntensity}
    background.current?.set(s.skyColor)
    fog.current?.color.set(s.fogColor)
  })
  return <>
    <color ref={background} attach="background" args={['#162430']}/>
    <fog ref={fog} attach="fog" args={['#162430',33,65]}/>
    <ambientLight ref={fill}/>
    <hemisphereLight ref={hemi}/>
    <directionalLight ref={key} castShadow shadow-mapSize-width={1024} shadow-mapSize-height={1024}
      shadow-bias={-0.0006} shadow-camera-left={-14} shadow-camera-right={14} shadow-camera-top={11} shadow-camera-bottom={-11}/>
    <group ref={sun} name="sun" visible={false}>
      <mesh><sphereGeometry args={[0.46,24,16]}/><meshBasicMaterial color="#ffe484" toneMapped={false}/></mesh>
      <mesh><sphereGeometry args={[0.58,24,12]}/><meshBasicMaterial color="#ffd36a" side={BackSide}
        transparent opacity={0.27} depthWrite={false} toneMapped={false}/></mesh>
      <mesh><sphereGeometry args={[0.71,24,12]}/><meshBasicMaterial color="#ffc45a" side={BackSide}
        transparent opacity={0.11} depthWrite={false} toneMapped={false}/></mesh>
    </group>
    <group ref={moon} name="moon" visible={false}>
      <mesh><sphereGeometry args={[0.40,24,16]}/><meshBasicMaterial color="#dceaff" toneMapped={false}/></mesh>
      {craters.map(([x,y,r])=><mesh key={x} position={[x,y,Math.sqrt(0.4**2-x*x-y*y)-0.005]} scale={[1,0.84,0.28]}>
        <sphereGeometry args={[r,12,8]}/><meshBasicMaterial color="#a3bddc" toneMapped={false}/></mesh>)}
      <mesh><sphereGeometry args={[0.53,24,12]}/><meshBasicMaterial color="#aecfff" side={BackSide}
        transparent opacity={0.19} depthWrite={false} toneMapped={false}/></mesh>
    </group>
    <points ref={starField} name="night stars" visible={false}>
      <bufferGeometry><bufferAttribute attach="attributes-position" args={[starPositions,3]}/></bufferGeometry>
      <pointsMaterial ref={starMat} color="#d7e8ff" transparent depthWrite={false} size={0.057} toneMapped={false}/>
    </points>
  </>
}

export function CelestialSky({nowMs,animateSky}:{nowMs:number|null;animateSky:boolean}) {
  return nowMs===null ? <NeutralLighting/> : <MovingSky nowMs={nowMs} animateSky={animateSky}/>
}
