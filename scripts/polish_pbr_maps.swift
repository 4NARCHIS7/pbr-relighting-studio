import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// =============================================================================
// Surgical 2.5D PBR Map Master Post-Processor (2336x1752 -> Lossless PNGs)
// Applies deterministic physical optics & look-dev fixes derived from 4-critic QC.
// =============================================================================

struct ImageRGBA {
    let width: Int
    let height: Int
    var data: [UInt8] // RGBA 8-bit, top-down

    @inline(__always)
    func idx(_ x: Int, _ y: Int) -> Int {
        let cx = max(0, min(width - 1, x))
        let cy = max(0, min(height - 1, y))
        return (cy * width + cx) * 4
    }

    @inline(__always)
    func rgb(_ x: Int, _ y: Int) -> (Float, Float, Float) {
        let i = idx(x, y)
        return (Float(data[i]), Float(data[i + 1]), Float(data[i + 2]))
    }

    @inline(__always)
    func luma(_ x: Int, _ y: Int) -> Float {
        let (r, g, b) = rgb(x, y)
        return 0.299 * r + 0.587 * g + 0.114 * b
    }

    mutating func setRGB(_ x: Int, _ y: Int, _ r: Float, _ g: Float, _ b: Float) {
        let i = (y * width + x) * 4
        data[i] = UInt8(max(0, min(255, Int(r + 0.5))))
        data[i + 1] = UInt8(max(0, min(255, Int(g + 0.5))))
        data[i + 2] = UInt8(max(0, min(255, Int(b + 0.5))))
        data[i + 3] = 255
    }
}

func loadImage(_ path: String) -> ImageRGBA {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        fatalError("Failed to load image: \(path)")
    }
    let w = cg.width
    let h = cg.height
    var bytes = [UInt8](repeating: 0, count: w * h * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: &bytes,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ImageRGBA(width: w, height: h, data: bytes)
}

func savePNG(_ img: ImageRGBA, path: String, grayscale: Bool = false) {
    let url = URL(fileURLWithPath: path)
    let w = img.width
    let h = img.height
    let cg: CGImage

    if grayscale {
        var gray = [UInt8](repeating: 0, count: w * h)
        for i in 0..<(w * h) {
            let r = Float(img.data[i * 4])
            let g = Float(img.data[i * 4 + 1])
            let b = Float(img.data[i * 4 + 2])
            gray[i] = UInt8(max(0, min(255, Int(0.299 * r + 0.587 * g + 0.114 * b + 0.5))))
        }
        let cs = CGColorSpaceCreateDeviceGray()
        let prov = CGDataProvider(data: Data(gray) as CFData)!
        cg = CGImage(
            width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 8,
            bytesPerRow: w, space: cs, bitmapInfo: CGBitmapInfo(rawValue: 0),
            provider: prov, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
    } else {
        var rgb24 = [UInt8](repeating: 0, count: w * h * 3)
        for i in 0..<(w * h) {
            rgb24[i * 3] = img.data[i * 4]
            rgb24[i * 3 + 1] = img.data[i * 4 + 1]
            rgb24[i * 3 + 2] = img.data[i * 4 + 2]
        }
        let cs = CGColorSpaceCreateDeviceRGB()
        let prov = CGDataProvider(data: Data(rgb24) as CFData)!
        cg = CGImage(
            width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 24,
            bytesPerRow: w * 3, space: cs, bitmapInfo: CGBitmapInfo(rawValue: 0),
            provider: prov, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
    }

    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fatalError("Failed to create PNG destination: \(path)")
    }
    CGImageDestinationAddImage(dest, cg, nil)
    if !CGImageDestinationFinalize(dest) {
        fatalError("Failed to finalize PNG: \(path)")
    }
}

@inline(__always)
func clamp(_ v: Float, _ lo: Float, _ hi: Float) -> Float {
    return min(hi, max(lo, v))
}

@inline(__always)
func smoothstep(_ e0: Float, _ e1: Float, _ x: Float) -> Float {
    let t = clamp((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)
}

@inline(__always)
func lerp(_ a: Float, _ b: Float, _ t: Float) -> Float {
    return a + (b - a) * t
}

// Fast separable box blur on single Float channel
func boxBlur(_ src: [Float], _ w: Int, _ h: Int, radius: Int) -> [Float] {
    var tmp = [Float](repeating: 0, count: w * h)
    var dst = [Float](repeating: 0, count: w * h)
    let inv = 1.0 / Float(2 * radius + 1)

    // Horizontal
    for y in 0..<h {
        let row = y * w
        var acc: Float = 0
        for dx in -radius...radius {
            acc += src[row + max(0, min(w - 1, dx))]
        }
        tmp[row] = acc * inv
        for x in 1..<w {
            let addX = min(w - 1, x + radius)
            let remX = max(0, x - radius - 1)
            acc += src[row + addX] - src[row + remX]
            tmp[row + x] = acc * inv
        }
    }

    // Vertical
    for x in 0..<w {
        var acc: Float = 0
        for dy in -radius...radius {
            acc += tmp[max(0, min(h - 1, dy)) * w + x]
        }
        dst[x] = acc * inv
        for y in 1..<h {
            let addY = min(h - 1, y + radius)
            let remY = max(0, y - radius - 1)
            acc += tmp[addY * w + x] - tmp[remY * w + x]
            dst[y * w + x] = acc * inv
        }
    }
    return dst
}

// =============================================================================
// Main Pipeline
// =============================================================================
let args = CommandLine.arguments
guard args.count >= 3 else {
    print("Usage: polish_pbr_maps <input_dir> <output_dir>")
    exit(1)
}
let inDir = args[1]
let outDir = args[2]
try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

let t0 = Date()
let origImg = loadImage("\(inDir)/original.jpeg")
let albIn = loadImage("\(inDir)/albedo.jpg")
let nrmIn = loadImage("\(inDir)/normal.jpg")
let depIn = loadImage("\(inDir)/depth.jpg")
let metIn = loadImage("\(inDir)/metallic.jpg")
let rghIn = loadImage("\(inDir)/roughness.jpg")
let trnIn = loadImage("\(inDir)/transmission.jpg")
let emiIn = loadImage("\(inDir)/emission.jpg")

let w = origImg.width
let h = origImg.height
let total = w * h
print("Loaded 8 maps (\(w)x\(h)) in \(String(format: "%.2f", Date().timeIntervalSince(t0)))s")

// Precompute luma arrays for fast high-pass & blur helpers
var origLuma = [Float](repeating: 0, count: total)
var albLuma = [Float](repeating: 0, count: total)
var emMask = [Float](repeating: 0, count: total)
for y in 0..<h {
    for x in 0..<w {
        let i = y * w + x
        origLuma[i] = origImg.luma(x, y)
        albLuma[i] = albIn.luma(x, y)
        let u = Float(x) / Float(w)
        let (er, eg, eb) = emiIn.rgb(x, y)
        let emMax = max(er, max(eg, eb))
        emMask[i] = (u < 0.24 && emMax > 14) ? clamp((emMax - 14) / 200.0, 0, 1) : 0
    }
}

let origBlur3 = boxBlur(origLuma, w, h, radius: 3)
let albBlur3 = boxBlur(albLuma, w, h, radius: 3)
let emDilated = boxBlur(emMask, w, h, radius: 3)

// -----------------------------------------------------------------------------
// 1. METALLIC.PNG — Slice false lamp wings, cut Bialetti black ink logo, denoise
// -----------------------------------------------------------------------------
var metOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
var cleanMetal = [Float](repeating: 0, count: total)

for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        var m = metIn.luma(x, y)

        // Denoise tiny JPEG artifacts
        if m < 22 { m = 0 }

        // Fix #1: Remove false white "wings" overlapping lamp frosted dome bottom rim
        if emDilated[i] > 0.02 {
            m = 0
        }
        if u < 0.24 && v < 0.562 && (u < 0.116 || u > 0.149) {
            m = 0
        }

        // Fix #2: Remove upper bakelite handle shoulder over-capture on right of Bialetti hinge
        if u > 0.654 && u < 0.680 && v > 0.592 && v < 0.625 {
            let (or_, og, ob) = origImg.rgb(x, y)
            if max(or_, max(og, ob)) < 58 {
                m = 0
            }
        }

        // Fix #3: Mask out ONLY crisp black printed L'Omino + BIALETTI ink using delighted albedo.jpg (zero room reflection!)
        if u > 0.576 && u < 0.622 && v > 0.622 && v < 0.706 && m > 128 {
            let al = albLuma[i]
            if al < 92 {
                let inkFade = smoothstep(55, 92, al)
                m *= inkFade
            }
        }

        cleanMetal[i] = m / 255.0
        metOut.setRGB(x, y, m, m, m)
    }
}
savePNG(metOut, path: "\(outDir)/metallic.png", grayscale: true)

// -----------------------------------------------------------------------------
// 2. EMISSION.PNG — Strictly pure #000000 outside dome, soft R roll-off, 0 overlap w/ metal
// -----------------------------------------------------------------------------
var emiOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
for y in 0..<h {
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        let (er, eg, eb) = emiIn.rgb(x, y)
        let emMax = max(er, max(eg, eb))
        if u < 0.24 && emMax > 14 && cleanMetal[i] < 0.08 {
            // Soft roll-off prevents flat R=255 clipping while preserving warm tungsten glow
            let r = er * 0.98
            let g = eg * 0.98
            let b = eb * 0.98
            emiOut.setRGB(x, y, r, g, b)
        } else {
            emiOut.setRGB(x, y, 0, 0, 0)
        }
    }
}
savePNG(emiOut, path: "\(outDir)/emission.png", grayscale: false)

// Precompute clean curtain & glass silhouettes from transmission.jpg
var curtainMask = [Float](repeating: 0, count: total)
var glassMask = [Float](repeating: 0, count: total)
var teaMask = [Float](repeating: 0, count: total)

for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        let (tr, tg, tb) = trnIn.rgb(x, y)
        let tMax = max(tr, max(tg, tb))
        if tMax < 16 || cleanMetal[i] > 0.25 || emMask[i] > 0.1 { continue }

        let alpha = smoothstep(14, 38, tMax)
        let depVal = depIn.luma(x, y)
        // Use depth > 180 to cleanly separate foreground glass (~225) from background curtain (~135)!
        if u > 0.454 && u < 0.553 && v > 0.712 && v < 0.888 && depVal > 180 {
            glassMask[i] = alpha
            // Organic tea detection directly from real photographic amber warmth in albedo.jpg (no fake box!)
            let (ar, ag, ab) = albIn.rgb(x, y)
            let redDom = (ar - ab) / max(ar, 1.0)
            let warmRatio = ar / max(ag, 1.0)
            let isLiquidBand = smoothstep(0.768, 0.786, v) * smoothstep(0.870, 0.854, v)
            let chromaticTea = smoothstep(0.45, 0.78, redDom) * smoothstep(1.35, 2.05, warmRatio)
            teaMask[i] = alpha * isLiquidBand * chromaticTea
        } else if u > 0.402 && u < 0.875 && depVal < 175 {
            curtainMask[i] = alpha
        }
    }
}
let teaMaskSoft = boxBlur(teaMask, w, h, radius: 2)

// -----------------------------------------------------------------------------
// 3. NORMAL.PNG — Flip X to true OpenGL, clamp backface Nz, soften corrugated curtain, normalize
// -----------------------------------------------------------------------------
var nrmOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
var nrmNz = [Float](repeating: 1.0, count: total)

for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        let (nr, ng, nb) = nrmIn.rgb(x, y)

        // Flip X globally (R_true = 255 - R -> +X right, +Y up, +Z camera = pure OpenGL!)
        var nx = -((nr / 255.0) * 2.0 - 1.0)
        var ny = (ng / 255.0) * 2.0 - 1.0
        var nz = (nb / 255.0) * 2.0 - 1.0

        // Fix negative-Z backface on narrow right jamb (x ~ 89%..93%)
        if nz < 0.16 {
            nz = 0.16
        }

        // Preserve raw fold Nz before softening for accurate Beer-Lambert optical path!
        let lenRaw = sqrt(nx * nx + ny * ny + nz * nz + 1e-6)
        nrmNz[i] = clamp(nz / lenRaw, 0.15, 1.0)

        // Soften overly corrugated "sheet metal" curtain folds into graceful woven linen (~0.52x XY)
        let cm = curtainMask[i]
        if cm > 0.01 {
            let damp = lerp(1.0, 0.52, cm)
            nx *= damp
            ny *= damp
        }

        // Subtle horizontal liquid meniscus hint inside glass tea top band (v ~ 0.768..0.785)
        if glassMask[i] > 0.5 && v > 0.768 && v < 0.784 && u > 0.467 && u < 0.535 {
            let menT = 1.0 - abs(v - 0.776) / 0.008
            let blend = clamp(menT, 0, 1) * 0.48
            nx = lerp(nx, 0.0, blend)
            ny = lerp(ny, 0.88, blend)
            nz = lerp(nz, 0.47, blend)
        }

        // Strict unit-vector renormalization (|N| = 1.0)
        let invLen = 1.0 / sqrt(nx * nx + ny * ny + nz * nz + 1e-6)
        nx *= invLen
        ny *= invLen
        nz *= invLen

        nrmOut.setRGB(x, y, (nx * 0.5 + 0.5) * 255.0, (ny * 0.5 + 0.5) * 255.0, (nz * 0.5 + 0.5) * 255.0)
    }
}
savePNG(nrmOut, path: "\(outDir)/normal.png", grayscale: false)

// Smooth Nz slightly for clean noise-free Beer-Lambert curtain thickness!
let nzSmooth = boxBlur(nrmNz, w, h, radius: 4)

// -----------------------------------------------------------------------------
// 4. TRANSMISSION.PNG — Physically Exact Beer-Lambert Synthesis!
//    Clear Glass (230,238,234) > Thin Linen (152,144,132) > Linen Folds (66,60,52)
//    Amber Tea (166,58,12) strictly < Clear Glass in ALL RGB channels + glass flutes!
// -----------------------------------------------------------------------------
var trnOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let i = y * w + x
        let cm = curtainMask[i]
        let gm = glassMask[i]

        if cm > 0.01 && gm < 0.01 {
            // Exact Beer-Lambert optical path through woven linen folds:
            // Stretched single layer (Nz ~ 0.98) -> thickness d ~ 1.0 -> bright warm linen (156,147,135)
            // Deep grazing folds (Nz ~ 0.48) -> thickness d ~ 2.1 -> deep fold attenuation (64,58,50)
            // ZERO balcony railing, ZERO window crossbars, ZERO table shadow on curtain_tail!
            let nz = clamp(nzSmooth[i], 0.42, 1.0)
            let thickness = 1.0 / pow(nz, 1.25) // ~1.0 on flat stretched weave, ~2.9 in deepest S-fold
            let weaveHP = clamp((albLuma[i] - albBlur3[i]) * 0.0045, -0.08, 0.08)

            let tr = pow(0.615, thickness) * (1.0 + weaveHP) * 255.0
            let tg = pow(0.585, thickness) * (1.0 + weaveHP) * 255.0
            let tb = pow(0.542, thickness) * (1.0 + weaveHP) * 255.0
            trnOut.setRGB(x, y, tr * cm, tg * cm, tb * cm)
        } else if gm > 0.01 {
            // Physically accurate fluted crystal glass + deep translucent cognac-amber tea!
            let nz = clamp(nrmNz[i], 0.30, 1.0)
            // Grazing edges & flute ridges slightly thicker glass (Fresnel + path length)
            let fluteMod = 0.74 + 0.26 * pow(nz, 0.75)

            // Clear crystal glass (upper half + transparent side glass walls + thick bottom)
            let clearR: Float = 232.0 * fluteMod
            let clearG: Float = 240.0 * fluteMod
            let clearB: Float = 236.0 * fluteMod

            // Deep translucent cognac-amber black tea (strictly < clear glass in R, G, B!)
            let depthGrad = 1.0 - 0.16 * smoothstep(0.77, 0.86, v)
            let teaR: Float = 172.0 * fluteMod * depthGrad
            let teaG: Float = 62.0 * fluteMod * depthGrad
            let teaB: Float = 13.0 * fluteMod * depthGrad

            let tm = clamp(teaMaskSoft[i], 0, 1)
            let outR = lerp(clearR, teaR, tm) * gm
            let outG = lerp(clearG, teaG, tm) * gm
            let outB = lerp(clearB, teaB, tm) * gm
            trnOut.setRGB(x, y, outR, outG, outB)
        } else {
            trnOut.setRGB(x, y, 0, 0, 0)
        }
    }
}
savePNG(trnOut, path: "\(outDir)/transmission.png", grayscale: false)

// -----------------------------------------------------------------------------
// 5. ALBEDO.PNG — Restore Parisian Window Exterior, Calibrate Metal F0, Restore Bialetti Logo & Wood HP
// -----------------------------------------------------------------------------
var albOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        var (ar, ag, ab) = albIn.rgb(x, y)
        let (or_, og, ob) = origImg.rgb(x, y)

        // Fix #1: Restore Parisian facade, mansard roof & wrought-iron balcony in left window!
        // Where albedo wiped window exterior to flat white (>230) and depth is deep exterior (<65)
        let depVal = depIn.luma(x, y)
        if u > 0.295 && u < 0.422 && v < 0.605 && (depVal < 72 || min(ar, min(ag, ab)) > 232) {
            let winBlend = smoothstep(82, 48, depVal)
            let softMax: Float = 224.0
            let sr = min(or_, softMax)
            let sg = min(og, softMax)
            let sb = min(ob, softMax)
            ar = lerp(ar, sr, winBlend)
            ag = lerp(ag, sg, winBlend)
            ab = lerp(ab, sb, winBlend)
        }

        // Fix #2: Calibrate bare metal F0 cleanly (eliminates dark gray "clay" metals + stem/base step)
        let m = cleanMetal[i]
        if m > 0.15 {
            let hp = clamp((albLuma[i] - albBlur3[i]) * 0.65, -18, 18)
            var tR: Float = 212
            var tG: Float = 211
            var tB: Float = 206
            if u < 0.25 {
                // Brushed steel lamp stem & base (unified F0!)
                tR = 196; tG = 194; tB = 190
            } else if u < 0.52 {
                // Tarnished silver teaspoon
                tR = 220; tG = 216; tB = 208
            } else {
                // Cast aluminum Bialetti body (preserve subtle aged patina modulation)
                let patina = clamp((albLuma[i] - 166.0) * 0.35, -16, 16)
                tR = 214 + patina; tG = 212 + patina; tB = 207 + patina
            }
            ar = lerp(ar, tR + hp, m)
            ag = lerp(ag, tG + hp, m)
            ab = lerp(ab, tB + hp, m)
        }

        // Fix #3: Preserve crisp black printed L'Omino + BIALETTI ink cleanly using delighted albedo.jpg
        if u > 0.576 && u < 0.622 && v > 0.622 && v < 0.706 {
            let al = albLuma[i]
            if al < 96 {
                let inkMask = smoothstep(96, 52, al)
                ar = lerp(ar, 44, inkMask)
                ag = lerp(ag, 43, inkMask)
                ab = lerp(ab, 42, inkMask)
            }
        }

        // Fix #4: Lift crushed black bakelite Bialetti handle & knob to physical dielectric floor (~42)
        if u > 0.585 && u < 0.720 && v > 0.540 && v < 0.720 && m < 0.1 && max(ar, max(ag, ab)) < 44 {
            ar = max(ar, 40)
            ag = max(ag, 40)
            ab = max(ab, 39)
        }

        // Fix #5: Lift shadowed curtain tail under right table corner to match upper linen
        if curtainMask[i] > 0.2 && u > 0.76 && v > 0.77 {
            let tailFactor = smoothstep(0.77, 0.85, v) * curtainMask[i]
            ar = lerp(ar, min(204, ar + 30), tailFactor)
            ag = lerp(ag, min(192, ag + 30), tailFactor)
            ab = lerp(ab, min(176, ab + 30), tailFactor)
        }

        // Fix #6: Transfer razor-sharp high-pass wood grain & @notmarat micro-detail from original.jpeg
        if v > 0.64 && m < 0.1 && glassMask[i] < 0.1 && curtainMask[i] < 0.1 {
            let origHP = clamp((origLuma[i] - origBlur3[i]) * 0.42, -24, 24)
            ar += origHP
            ag += origHP
            ab += origHP
        }

        // Clamp diffuse ceiling cleanly (no blown 245+ illegal diffuse whites)
        ar = min(ar, 228)
        ag = min(ag, 226)
        ab = min(ab, 224)

        albOut.setRGB(x, y, ar, ag, ab)
    }
}
savePNG(albOut, path: "\(outDir)/albedo.png", grayscale: false)

// -----------------------------------------------------------------------------
// 6. ROUGHNESS.PNG — Unify Glass (no tea step!), Flatten Lamp Dome Glare, Calibrate Materials
// -----------------------------------------------------------------------------
var rghOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
for y in 0..<h {
    let v = Float(y) / Float(h)
    for x in 0..<w {
        let u = Float(x) / Float(w)
        let i = y * w + x
        var r = rghIn.luma(x, y)

        // Fix #1: Entire fluted glass tumbler uniformly crystal smooth (16 +/- 3, ZERO tea-line step!)
        if glassMask[i] > 0.05 {
            let micro = clamp((r - 26.0) * 0.12, -3, 3)
            r = lerp(r, 15.0 + micro, glassMask[i])
        }

        // Fix #2: Frosted opal lamp dome uniformly satin-gloss (48 +/- 3, ZERO right-side window glare!)
        if emMask[i] > 0.05 {
            let micro = clamp((r - 60.0) * 0.10, -3, 3)
            r = lerp(r, 48.0 + micro, emMask[i])
        }

        // Fix #3: Bare metals unified (kills vertical glare stripes on lamp & spoon bowl blob!)
        let m = cleanMetal[i]
        if m > 0.15 {
            let micro = clamp((albLuma[i] - albBlur3[i]) * 0.25, -5, 5)
            var targetR: Float = 84
            if u < 0.25 { targetR = 76 }       // brushed stainless lamp stem & base
            else if u < 0.52 { targetR = 45 }  // polished vintage silver teaspoon
            else { targetR = 86 }              // worn cast aluminum Bialetti
            r = lerp(r, targetR + micro, m)
        }

        // Fix #4: Matte Parisian limestone exterior behind window (kills glossy 43 hybrid!)
        let depVal = depIn.luma(x, y)
        if u > 0.30 && u < 0.425 && v < 0.60 && depVal < 48 {
            r = lerp(r, 208.0, smoothstep(50, 25, depVal))
        }

        // Fix #5: Velvety matte dark figs (prevent dark-albedo glossiness!)
        if u > 0.245 && u < 0.345 && v > 0.720 && v < 0.785 && depVal > 195 {
            let (or_, og, ob) = origImg.rgb(x, y)
            if max(or_, max(og, ob)) < 98 && (ob + 10) >= og {
                r = max(r, 168)
            }
        }

        // Fix #6: Matte woven cotton napkin ONLY (distinguish beige cotton albLuma > 130 from dark walnut table < 105!)
        if u > 0.53 && u < 0.81 && v > 0.89 && depVal > 224 && albLuma[i] > 125 {
            let napMask = smoothstep(125, 148, albLuma[i]) * smoothstep(224, 236, depVal)
            r = lerp(r, 214.0, napMask)
        }

        rghOut.setRGB(x, y, r, r, r)
    }
}
savePNG(rghOut, path: "\(outDir)/roughness.png", grayscale: true)

// -----------------------------------------------------------------------------
// 7. DEPTH.PNG — Preserve Seamless Wall/Corner + Edge-Preserving Bilateral Denoise + Un-clip Napkin
// -----------------------------------------------------------------------------
func bilateralSmooth(_ src: [Float], _ w: Int, _ h: Int, radius: Int, sigmaS: Float, sigmaR: Float) -> [Float] {
    let inv2S2: Float = 1.0 / (2.0 * sigmaS * sigmaS)
    let inv2R2: Float = 1.0 / (2.0 * sigmaR * sigmaR)
    var sWeights = [Float](repeating: 0, count: radius * 2 + 1)
    for k in -radius...radius { sWeights[k + radius] = exp(-Float(k * k) * inv2S2) }

    var tmp = [Float](repeating: 0, count: w * h)
    for y in 0..<h {
        let row = y * w
        for x in 0..<w {
            let c = src[row + x]
            var acc: Float = 0
            var wsum: Float = 0
            for k in -radius...radius {
                let nx = max(0, min(w - 1, x + k))
                let v = src[row + nx]
                let dv = v - c
                let wt = sWeights[k + radius] * exp(-dv * dv * inv2R2)
                acc += v * wt
                wsum += wt
            }
            tmp[row + x] = acc / wsum
        }
    }
    var dst = [Float](repeating: 0, count: w * h)
    for y in 0..<h {
        for x in 0..<w {
            let c = tmp[y * w + x]
            var acc: Float = 0
            var wsum: Float = 0
            for k in -radius...radius {
                let ny = max(0, min(h - 1, y + k))
                let v = tmp[ny * w + x]
                let dv = v - c
                let wt = sWeights[k + radius] * exp(-dv * dv * inv2R2)
                acc += v * wt
                wsum += wt
            }
            dst[y * w + x] = acc / wsum
        }
    }
    return dst
}

var depRaw = [Float](repeating: 0, count: total)
for y in 0..<h {
    for x in 0..<w {
        let i = y * w + x
        var d = depIn.luma(x, y)
        // Softly un-clip front cotton napkin (236..255 -> 236..249 + subtle fold relief)
        if d > 236 {
            let excess = (d - 236.0) / 19.0
            let foldBump = (nrmNz[i] - 0.85) * 6.0
            d = 236.0 + excess * 12.0 + foldBump
        }
        depRaw[i] = d
    }
}

// 2-pass edge-preserving bilateral denoise kills AI 1-3 graylevel surface ripples on curved
// bowl/figs/table (eliminates hairy tangent shadow fringes!) while keeping all object edges razor-sharp!
let depSm1 = bilateralSmooth(depRaw, w, h, radius: 9, sigmaS: 4.5, sigmaR: 6.0)
let depSm2 = bilateralSmooth(depSm1, w, h, radius: 9, sigmaS: 4.5, sigmaR: 5.5)

var depOut = ImageRGBA(width: w, height: h, data: [UInt8](repeating: 0, count: total * 4))
for y in 0..<h {
    for x in 0..<w {
        let d = depSm2[y * w + x]
        depOut.setRGB(x, y, d, d, d)
    }
}
savePNG(depOut, path: "\(outDir)/depth.png", grayscale: true)

print("Polished all 7 lossless PNG maps (\(w)x\(h)) into \(outDir) in \(String(format: "%.2f", Date().timeIntervalSince(t0)))s")
