#!/usr/bin/env python3
"""
Zero-Dependency Procedural PBR Fallback Scene Generator

Analytically raycasts a studio still-life test scene (architectural fluted wall,
stone plinth tabletop, brushed brass sphere, glossy dark emerald glass cylinder,
mirror chrome sphere, and matte terracotta chamfered block) into 7 pixel-aligned
PBR maps:
  - albedo.png       (RGB, delighted base colors)
  - normal.png       (RGB, camera-space OpenGL normal map)
  - depth.png        (Grayscale L, closest=white, farthest=dark, sharp silhouettes)
  - metallic.png     (Grayscale L, metals=bright, non-metals=pure black)
  - roughness.png    (Grayscale L, glossy=near-black, matte=light gray)
  - transmission.png (RGB, emerald glass translucency on pure black background)
  - emission.png     (RGB, pure black — no self-luminous emitter in test scene)

Requires only Python 3 standard library (math, struct, zlib, pathlib).
"""

from __future__ import annotations

import argparse
import math
import struct
import time
import zlib
from pathlib import Path


def write_png(path: Path, width: int, height: int, data: bytearray, color_type: int) -> None:
    """Write an 8-bit PNG (color_type=2 for RGB, color_type=0 for Grayscale)."""
    bpp = 3 if color_type == 2 else 1
    stride = width * bpp
    raw = bytearray((stride + 1) * height)
    pos = 0
    for y in range(height):
        raw[pos] = 0  # Filter type 0 (None)
        pos += 1
        row_start = y * stride
        raw[pos : pos + stride] = data[row_start : row_start + stride]
        pos += stride

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    idat = zlib.compress(raw, level=6)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png)


def hash2(x: float, y: float) -> float:
    """Deterministic smooth-ish pseudo-random hash in [0, 1]."""
    v = math.sin(x * 127.1 + y * 311.7) * 43758.5453123
    return v - math.floor(v)


def value_noise(x: float, y: float) -> float:
    ix = math.floor(x)
    iy = math.floor(y)
    fx = x - ix
    fy = y - iy
    ux = fx * fx * (3.0 - 2.0 * fx)
    uy = fy * fy * (3.0 - 2.0 * fy)
    a = hash2(ix, iy)
    b = hash2(ix + 1, iy)
    c = hash2(ix, iy + 1)
    d = hash2(ix + 1, iy + 1)
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy


def fbm2(x: float, y: float) -> float:
    return 0.65 * value_noise(x, y) + 0.35 * value_noise(x * 2.13 + 7.1, y * 2.13 - 3.7)


def clamp01(v: float) -> float:
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def norm3(x: float, y: float, z: float) -> tuple[float, float, float]:
    inv = 1.0 / math.sqrt(x * x + y * y + z * z + 1e-12)
    return (x * inv, y * inv, z * inv)


def generate_scene(width: int, height: int, output_dir: Path) -> None:
    t0 = time.perf_counter()
    output_dir.mkdir(parents=True, exist_ok=True)

    albedo_buf = bytearray(width * height * 3)
    normal_buf = bytearray(width * height * 3)
    depth_buf = bytearray(width * height)
    metallic_buf = bytearray(width * height)
    roughness_buf = bytearray(width * height)
    transmission_buf = bytearray(width * height * 3)
    emission_buf = bytearray(width * height * 3)

    aspect = width / height

    # Camera setup: orthographic/mild-2.5D viewing down -Z
    # World X in [-aspect/2, +aspect/2], World Y in [-0.5, +0.5], Z in [0.0, 1.0] (1.0 = closest)
    # Horizon / tabletop join at y = -0.14
    table_y_top = -0.14
    table_y_bottom = -0.50

    # --- Scene Geometry Definitions (all in isotropic world coordinates) ---
    # 1. Hero Brushed Brass Sphere (center-left foreground)
    s1_cx, s1_cy, s1_r = -0.15, -0.055, 0.215
    s1_zbase = 0.56  # center Z; front reaches 0.56 + 0.215*1.55 = 0.89

    # 2. Glossy Dark Emerald Glass Cylinder (center-right mid-foreground)
    cyl_cx = 0.225
    cyl_r = 0.128
    cyl_y0 = -0.255  # bottom contact on tabletop
    cyl_y1 = 0.275   # top rim
    cyl_zbase = 0.44 # center Z; front reaches ~0.68
    cyl_tilt = 0.18  # slight top-ellipse visibility to show 3D cylinder cap

    # 3. Mirror Chrome Small Sphere (front-right)
    s2_cx, s2_cy, s2_r = 0.34, -0.245, 0.095
    s2_zbase = 0.72  # very foreground, front reaches ~0.91

    # 4. Matte Terracotta Chamfered Architectural Block (left midground)
    # Rotated 32 degrees around Y axis so both left & right faces catch contrasting raking light!
    box_cx, box_cy = -0.435, -0.115
    box_hx, box_hy, box_hz = 0.092, 0.145, 0.092
    box_zbase = 0.42
    ang = math.radians(32.0)
    cos_a, sin_a = math.cos(ang), math.sin(ang)

    # Precompute inverse dimensions
    inv_w = 1.0 / width
    inv_h = 1.0 / height

    # Helper constants for fast loops
    pi = math.pi
    sqrt = math.sqrt
    sin = math.sin
    cos = math.cos
    atan2 = math.atan2

    for py in range(height):
        # py=0 is top of PNG -> v=1.0 -> y=+0.5
        v = 1.0 - (py + 0.5) * inv_h
        wy = v - 0.5
        row_rgb = py * width * 3
        row_g = py * width

        # Tabletop vertical slope: from y = -0.14 (back wall edge) to y = -0.50 (front edge)
        is_table_row = wy <= table_y_top
        if is_table_row:
            t_table = (table_y_top - wy) / (table_y_top - table_y_bottom)  # 0 at back, 1 at bottom
            table_z = 0.13 + 0.45 * (t_table ** 1.08)
        else:
            t_table = 0.0
            table_z = 0.0

        # Precompute vertical checks for spheres & cylinder & box
        dy1 = wy - s1_cy
        dy1_sq = dy1 * dy1
        s1_in_y = abs(dy1) <= s1_r

        dy2 = wy - s2_cy
        dy2_sq = dy2 * dy2
        s2_in_y = abs(dy2) <= s2_r

        cyl_cap_ry = cyl_r * cyl_tilt
        cyl_in_y = (wy >= cyl_y0 - cyl_cap_ry) and (wy <= cyl_y1 + cyl_cap_ry)

        box_y_min = box_cy - box_hy
        box_y_max = box_cy + box_hy
        box_in_y = (wy >= box_y_min) and (wy <= box_y_max)

        for px in range(width):
            u = (px + 0.5) * inv_w
            wx = (u - 0.5) * aspect
            best_trans = (0.0, 0.0, 0.0)

            # =================================================================
            # Layer 0: Architectural Backdrop Wall & Stone Plinth Tabletop
            # =================================================================
            if is_table_row:
                # Stone plinth tabletop tilted toward camera (normal mostly +Y and slightly +Z)
                # Plus subtle natural honed slate texture
                n_tex = fbm2(wx * 14.0 + 3.1, t_table * 18.0 + 1.4)
                n_fine = value_noise(wx * 48.0, t_table * 55.0)
                grain = (n_tex - 0.5) * 0.08 + (n_fine - 0.5) * 0.03

                # Subtle stone seam line
                seam = 1.0
                if abs(wx - 0.04) < 0.003:
                    seam = 0.85

                best_z = table_z + (n_fine - 0.5) * 0.0018
                # Normal tilts upward (+Y) and gently forward (+Z)
                nx_b = (value_noise(wx * 48.0 + 0.3, t_table * 55.0) - n_fine) * 0.14
                ny_b = 0.86 + (value_noise(wx * 48.0, t_table * 55.0 + 0.3) - n_fine) * 0.10
                nz_b = 0.51
                best_n = norm3(nx_b, ny_b, nz_b)
                base_v = clamp01(0.32 + grain) * seam
                best_alb = (base_v * 0.96, base_v * 0.98, base_v * 1.04)
                best_met = 0.0
                best_rough = clamp01(0.42 + (n_tex - 0.5) * 0.18)
            else:
                # Architectural plaster back wall with:
                #   - Left fluted column panel (wx in [-0.67, -0.18])
                #   - Recessed warm arch niche on center-right (center wx=0.14, wy=0.05)
                wall_z = 0.115
                nx_w, ny_w, nz_w = 0.0, 0.0, 1.0
                # Plaster micro-texture
                p_tex = fbm2(wx * 11.0 + 2.3, wy * 11.0 + 5.7)
                p_fine = value_noise(wx * 42.0, wy * 42.0)
                plaster_alb = 0.56 + (p_tex - 0.5) * 0.07 + (p_fine - 0.5) * 0.025
                best_alb = (plaster_alb * 1.02, plaster_alb * 0.98, plaster_alb * 0.93)
                best_met = 0.0
                best_rough = clamp01(0.84 + (p_tex - 0.5) * 0.12)

                # Recessed architectural arch niche on right-center
                arch_cx = 0.16
                arch_hw = 0.255
                arch_top_y = 0.16
                in_arch = False
                arch_edge_dist = 1.0
                if abs(wx - arch_cx) < arch_hw:
                    if wy <= arch_top_y:
                        in_arch = True
                        arch_edge_dist = arch_hw - abs(wx - arch_cx)
                    else:
                        adx = wx - arch_cx
                        ady = wy - arch_top_y
                        ar = sqrt(adx * adx + ady * ady)
                        if ar < arch_hw:
                            in_arch = True
                            arch_edge_dist = arch_hw - ar

                if in_arch:
                    bevel_w = 0.014
                    if arch_edge_dist < bevel_w:
                        # Crisp beveled reveal inside the arch opening!
                        t_bev = arch_edge_dist / bevel_w
                        wall_z = 0.115 - 0.048 * t_bev
                        if wy <= arch_top_y:
                            nx_w = -0.68 if wx > arch_cx else 0.68
                            ny_w = 0.0
                        else:
                            adx = wx - arch_cx
                            ady = wy - arch_top_y
                            inv_r = 1.0 / (sqrt(adx * adx + ady * ady) + 1e-6)
                            nx_w = -adx * inv_r * 0.68
                            ny_w = -ady * inv_r * 0.68
                        nz_w = 0.73
                    else:
                        wall_z = 0.067
                        # Subtle darker warm slate plaster inside niche
                        niche_v = 0.43 + (p_tex - 0.5) * 0.06
                        best_alb = (niche_v * 0.94, niche_v * 0.96, niche_v * 1.02)
                        best_rough = clamp01(0.88 + (p_tex - 0.5) * 0.10)

                # Vertical architectural flutes on left wall panel
                elif -0.62 < wx < -0.17 and wy > -0.13 and wy < 0.44:
                    flute_period = 0.056
                    phase = ((wx + 0.62) / flute_period) * 2.0 * pi
                    # Concave scalloped flutes for crisp raking highlights & shadows
                    flute_h = 0.5 * (1.0 - cos(phase))
                    wall_z = 0.125 + 0.032 * flute_h
                    # Derivative d(wall_z)/d(wx) -> normal tilt in X
                    dz_dx = 0.032 * 0.5 * sin(phase) * (2.0 * pi / flute_period) * 0.28
                    nx_w = -dz_dx
                    ny_w = 0.0
                    nz_w = 1.0
                    flute_v = 0.60 + (p_tex - 0.5) * 0.05
                    best_alb = (flute_v * 1.03, flute_v * 0.99, flute_v * 0.93)
                    best_rough = clamp01(0.76 + (p_tex - 0.5) * 0.10)

                # Add subtle plaster micro-normal perturbation
                nx_w += (value_noise(wx * 42.0 + 0.25, wy * 42.0) - p_fine) * 0.09
                ny_w += (value_noise(wx * 42.0, wy * 42.0 + 0.25) - p_fine) * 0.09
                best_z = wall_z
                best_n = norm3(nx_w, ny_w, nz_w)

            # =================================================================
            # Object 4: Matte Terracotta Chamfered Architectural Block (Rotated)
            # =================================================================
            if box_in_y and abs(wx - box_cx) <= 0.16:
                # Raycast orthogonally along -Z from z=+2.0 in rotated box space
                rx0 = wx - box_cx
                # Slab intersection in XZ plane with rotated axes:
                # Local u_b = cos_a * rx + sin_a * rz
                # Local w_b = -sin_a * rx + cos_a * rz
                # Since ray moves in -Z (dx=0, dz=-1): rz(t) = 1.0 - t
                # Solve |cos_a * rx0 + sin_a * rz| <= box_hx  and |-sin_a * rx0 + cos_a * rz| <= box_hz
                # Bounds on rz from slab 1 (u_b):
                z_lo1 = (-box_hx - cos_a * rx0) / sin_a
                z_hi1 = (box_hx - cos_a * rx0) / sin_a
                if z_lo1 > z_hi1:
                    z_lo1, z_hi1 = z_hi1, z_lo1
                # Bounds on rz from slab 2 (w_b):
                z_lo2 = (-box_hz + sin_a * rx0) / cos_a
                z_hi2 = (box_hz + sin_a * rx0) / cos_a
                if z_lo2 > z_hi2:
                    z_lo2, z_hi2 = z_hi2, z_lo2

                rz_enter = max(z_lo1, z_lo2)
                rz_exit = min(z_hi1, z_hi2)
                if rz_exit >= rz_enter:
                    # Front-most hit is rz_exit (largest Z toward camera)
                    hit_z = box_zbase + rz_exit * 1.35
                    if hit_z > best_z:
                        # Determine which rotated face we hit (or chamfer near edge)
                        eps_edge = 0.012
                        d1 = abs(rz_exit - z_hi1)
                        d2 = abs(rz_exit - z_hi2)
                        # Face 1 outward normal (+u_b -> (+cos_a, 0, +sin_a) since sin_a>0)
                        n1x, n1z = cos_a, sin_a
                        # Face 2 outward normal (+w_b -> (-sin_a, 0, +cos_a) since cos_a>0)
                        n2x, n2z = -sin_a, cos_a

                        if d1 < eps_edge and d2 < eps_edge:
                            # Smooth chamfered vertical corner!
                            t_ch = clamp01(0.5 + (d2 - d1) / (2.0 * eps_edge))
                            bnx = n1x * t_ch + n2x * (1.0 - t_ch)
                            bnz = n1z * t_ch + n2z * (1.0 - t_ch)
                            bny = 0.0
                        elif d1 < d2:
                            bnx, bny, bnz = n1x, 0.0, n1z
                        else:
                            bnx, bny, bnz = n2x, 0.0, n2z

                        # Subtle top bevel
                        dist_top = box_y_max - wy
                        if dist_top < 0.012:
                            tb = 1.0 - dist_top / 0.012
                            bny = tb * 0.72
                            bnx *= (1.0 - tb * 0.35)
                            bnz *= (1.0 - tb * 0.35)

                        # Matte terracotta clay mineral texture
                        clay_n = fbm2(wx * 30.0 + 4.2, wy * 30.0 + 1.9)
                        clay_fine = value_noise(wx * 85.0, wy * 85.0)
                        bnx += (value_noise(wx * 85.0 + 0.3, wy * 85.0) - clay_fine) * 0.14
                        bny += (value_noise(wx * 85.0, wy * 85.0 + 0.3) - clay_fine) * 0.14
                        c_var = (clay_n - 0.5) * 0.09 + (clay_fine - 0.5) * 0.03

                        best_z = hit_z
                        best_n = norm3(bnx, bny, bnz)
                        best_alb = (
                            clamp01(0.72 + c_var),
                            clamp01(0.41 + c_var * 0.7),
                            clamp01(0.31 + c_var * 0.5),
                        )
                        best_met = 0.0
                        best_rough = clamp01(0.87 + (clay_n - 0.5) * 0.10)

            # =================================================================
            # Object 2: Glossy Dark Emerald Glass Cylinder (Center-Right)
            # =================================================================
            if cyl_in_y:
                cdx = wx - cyl_cx
                if abs(cdx) <= cyl_r:
                    cz_side = sqrt(max(0.0, cyl_r * cyl_r - cdx * cdx))
                    # Top elliptical cap check
                    top_dy = wy - cyl_y1
                    cap_y_bound = cz_side * cyl_tilt
                    bot_dy = wy - cyl_y0

                    hit_cyl = False
                    if top_dy >= -cap_y_bound and top_dy <= cap_y_bound:
                        # Top glossy cap of cylinder
                        # Map ellipse point to depth across cylinder top
                        z_cap_local = -top_dy / max(cyl_tilt, 1e-4)
                        cyl_z = cyl_zbase + z_cap_local * 1.45
                        if cyl_z > best_z:
                            hit_cyl = True
                            # Gently beveled rim near the perimeter
                            r_cap = sqrt(cdx * cdx + z_cap_local * z_cap_local) / cyl_r
                            if r_cap > 0.88:
                                rim_t = (r_cap - 0.88) / 0.12
                                cnx = (cdx / cyl_r) * rim_t * 0.75
                                cnz = (z_cap_local / cyl_r) * rim_t * 0.75 + 0.25
                                cny = 0.92 * (1.0 - rim_t * 0.45)
                            else:
                                cnx, cny, cnz = 0.0, 0.94, 0.34
                            best_z = cyl_z
                            best_n = norm3(cnx, cny, cnz)
                    elif wy < cyl_y1 - cap_y_bound and bot_dy >= -cap_y_bound:
                        # Curved cylindrical body!
                        cyl_z = cyl_zbase + cz_side * 1.45
                        if cyl_z > best_z:
                            hit_cyl = True
                            cnx = cdx / cyl_r
                            cnz = cz_side / cyl_r
                            cny = 0.0
                            # Subtle vertical glass fluting / rim fillet near top
                            dist_rim = (cyl_y1 - cap_y_bound) - wy
                            if dist_rim < 0.012:
                                rf = 1.0 - dist_rim / 0.012
                                cny = rf * 0.45
                            best_z = cyl_z
                            best_n = norm3(cnx, cny, cnz)

                    if hit_cyl:
                        # Deep emerald-obsidian glazed glass: very low roughness (0.045) -> razor bulb highlight!
                        g_var = (fbm2(wx * 18.0, wy * 18.0) - 0.5) * 0.015
                        best_alb = (
                            clamp01(0.085 + g_var),
                            clamp01(0.275 + g_var),
                            clamp01(0.285 + g_var),
                        )
                        best_met = 0.0
                        best_rough = clamp01(0.045 + abs(g_var) * 0.5)
                        # Optical emerald transmission tint for colored glass shadows & caustics
                        edge_t = clamp01(cz_side / cyl_r)
                        t_gain = 0.55 + 0.45 * edge_t
                        best_trans = (0.18 * t_gain, 0.72 * t_gain, 0.64 * t_gain)

            # =================================================================
            # Object 1: Hero Brushed Brass / Gold Sphere (Center-Left Foreground)
            # =================================================================
            if s1_in_y:
                dx1 = wx - s1_cx
                r1_sq = dx1 * dx1 + dy1_sq
                if r1_sq <= s1_r * s1_r:
                    dz1 = sqrt(max(0.0, s1_r * s1_r - r1_sq))
                    s1_z = s1_zbase + dz1 * 1.62
                    if s1_z > best_z:
                        snx = dx1 / s1_r
                        sny = dy1 / s1_r
                        snz = dz1 / s1_r
                        # Subtle lathe-brushed metallic micro-anisotropy around horizontal bands
                        lat = math.asin(clamp01((sny + 1.0) * 0.5) * 2.0 - 1.0)
                        lon = atan2(snx, snz)
                        brush = sin(lat * 180.0 + value_noise(lon * 8.0, lat * 60.0) * 3.5) * 0.5 + 0.5
                        brush_n = (brush - 0.5) * 0.032
                        sny_b = sny + brush_n
                        best_z = s1_z
                        best_n = norm3(snx, sny_b, snz)
                        # Rich warm brushed champagne brass
                        b_tint = (brush - 0.5) * 0.03
                        best_alb = (
                            clamp01(0.86 + b_tint),
                            clamp01(0.71 + b_tint * 0.8),
                            clamp01(0.45 + b_tint * 0.5),
                        )
                        best_met = 0.96
                        best_rough = clamp01(0.165 + (brush - 0.5) * 0.065)
                        best_trans = (0.0, 0.0, 0.0)

            # =================================================================
            # Object 3: Mirror Chrome Small Sphere (Right Foreground)
            # =================================================================
            if s2_in_y:
                dx2 = wx - s2_cx
                r2_sq = dx2 * dx2 + dy2_sq
                if r2_sq <= s2_r * s2_r:
                    dz2 = sqrt(max(0.0, s2_r * s2_r - r2_sq))
                    s2_z = s2_zbase + dz2 * 1.85
                    if s2_z > best_z:
                        best_z = s2_z
                        best_n = norm3(dx2 / s2_r, dy2 / s2_r, dz2 / s2_r)
                        best_alb = (0.91, 0.93, 0.96)
                        best_met = 1.0
                        best_rough = 0.042
                        best_trans = (0.0, 0.0, 0.0)

            # =================================================================
            # Pack outputs into PNG buffers
            # =================================================================
            idx3 = row_rgb + px * 3
            idx1 = row_g + px

            albedo_buf[idx3] = int(clamp01(best_alb[0]) * 255.0 + 0.5)
            albedo_buf[idx3 + 1] = int(clamp01(best_alb[1]) * 255.0 + 0.5)
            albedo_buf[idx3 + 2] = int(clamp01(best_alb[2]) * 255.0 + 0.5)

            # OpenGL camera-space normal encoding: [-1, 1] -> [0, 255]
            normal_buf[idx3] = int(clamp01(best_n[0] * 0.5 + 0.5) * 255.0 + 0.5)
            normal_buf[idx3 + 1] = int(clamp01(best_n[1] * 0.5 + 0.5) * 255.0 + 0.5)
            normal_buf[idx3 + 2] = int(clamp01(best_n[2] * 0.5 + 0.5) * 255.0 + 0.5)

            depth_buf[idx1] = int(clamp01(best_z) * 255.0 + 0.5)
            metallic_buf[idx1] = int(clamp01(best_met) * 255.0 + 0.5)
            roughness_buf[idx1] = int(clamp01(best_rough) * 255.0 + 0.5)

            transmission_buf[idx3] = int(clamp01(best_trans[0]) * 255.0 + 0.5)
            transmission_buf[idx3 + 1] = int(clamp01(best_trans[1]) * 255.0 + 0.5)
            transmission_buf[idx3 + 2] = int(clamp01(best_trans[2]) * 255.0 + 0.5)

    # Clear stale original.* files from any prior scene so Breakdown Wipe never mixes scenes
    for ext in ("jpeg", "jpg", "png", "webp"):
        (output_dir / f"original.{ext}").unlink(missing_ok=True)

    write_png(output_dir / "albedo.png", width, height, albedo_buf, color_type=2)
    write_png(output_dir / "normal.png", width, height, normal_buf, color_type=2)
    write_png(output_dir / "depth.png", width, height, depth_buf, color_type=0)
    write_png(output_dir / "metallic.png", width, height, metallic_buf, color_type=0)
    write_png(output_dir / "roughness.png", width, height, roughness_buf, color_type=0)
    write_png(output_dir / "transmission.png", width, height, transmission_buf, color_type=2)
    write_png(output_dir / "emission.png", width, height, emission_buf, color_type=2)

    elapsed = time.perf_counter() - t0
    print(f"Generated 7 procedural PBR maps ({width}x{height}) in {output_dir} ({elapsed:.2f}s)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate 7 procedural fallback PBR maps.")
    parser.add_argument("--width", type=int, default=1024, help="Output image width in pixels (16..8192)")
    parser.add_argument("--height", type=int, default=768, help="Output image height in pixels (16..8192)")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("public/maps"),
        help="Output directory for generated PBR PNG maps (default: public/maps)",
    )
    args = parser.parse_args()
    if not (16 <= args.width <= 8192) or not (16 <= args.height <= 8192):
        parser.error("--width and --height must be between 16 and 8192")
    generate_scene(args.width, args.height, args.output)


if __name__ == "__main__":
    main()
