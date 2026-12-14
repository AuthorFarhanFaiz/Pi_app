#!/usr/bin/env python3
"""
Builds broadcast-grade 1920x1080 transparent motion-graphics layers (PNG with alpha)
for every scene of TRADE_CONNECT_PI_OFFICIAL_FINAL_SUBMISSION.mp4 using ImageMagick.
"""
import os
import subprocess
import sys

OUT_DIR = "deliverables/final-video/frames"
os.makedirs(OUT_DIR, exist_ok=True)

FONT_BOLD = "Liberation-Sans-Bold"
FONT_REG = "Liberation-Sans"
FONT_MONO = "JetBrains-Mono-Bold"
FONT_MONO_REG = "JetBrains-Mono-Regular"

# Palette matching midpoint reference TRADE_CONNECT_PI_THUMBNAIL.png
GOLD = "#E4C05A"
GOLD_DEEP = "#D4AF37"
GOLD_BORDER = "rgba(212,175,55,0.48)"
GOLD_FILL = "rgba(212,175,55,0.13)"
WHITE = "#F7F6F2"
MUTED = "#B0BACB"
DIM = "#7D8799"
CARD_BG = "rgba(13,18,28,0.88)"
CARD_BG_STRONG = "rgba(11,15,24,0.93)"
CARD_BORDER = "rgba(255,255,255,0.13)"
EMERALD = "#34D399"
EMERALD_FILL = "rgba(52,211,153,0.14)"
EMERALD_BORDER = "rgba(52,211,153,0.45)"
AMBER = "#F59E0B"
AMBER_FILL = "rgba(245,158,11,0.14)"
AMBER_BORDER = "rgba(245,158,11,0.45)"


def run_convert(args: list[str]) -> None:
    cmd = ["convert"] + args
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        print("CONVERT ERROR:", res.stderr, file=sys.stderr)
        raise RuntimeError(f"convert failed: {res.stderr[:500]}")


def esc(text: str) -> str:
    return text.replace("\\", "\\\\").replace("'", "\\'").replace('"', '\\"')


def draw_rect(x1, y1, x2, y2, fill, stroke="none", sw=1.5, r=14) -> list[str]:
    ops = ["-fill", fill, "-stroke", stroke, "-strokewidth", str(sw)]
    ops += ["-draw", f"roundrectangle {x1},{y1} {x2},{y2} {r},{r}"]
    return ops


def draw_text(x, y, text, size=24, fill=WHITE, font=FONT_REG, gravity="NorthWest", kerning=0) -> list[str]:
    ops = [
        "-gravity", gravity,
        "-font", font,
        "-pointsize", str(size),
        "-fill", fill,
        "-stroke", "none",
    ]
    if kerning:
        ops += ["-kerning", str(kerning)]
    else:
        ops += ["-kerning", "0"]
    ops += ["-annotate", f"+{x}+{y}", text]
    return ops


def draw_header(chapter_label: str) -> list[str]:
    """Persistent refined top brand header bar (y: 34..92)."""
    ops = []
    # Subtle top bar scrim
    ops += ["-fill", "rgba(9,12,18,0.52)", "-stroke", "none", "-draw", "rectangle 0,0 1920,104"]
    ops += ["-fill", "none", "-stroke", "rgba(212,175,55,0.22)", "-strokewidth", "1", "-draw", "line 72,104 1848,104"]
    # Brand [π] mark
    ops += draw_rect(72, 30, 120, 78, GOLD_FILL, GOLD_DEEP, sw=1.8, r=10)
    ops += draw_text(86, 36, "π", size=30, fill=GOLD, font=FONT_BOLD)
    ops += draw_text(138, 40, "TRADE CONNECT PI", size=24, fill=WHITE, font=FONT_BOLD, kerning=2.2)
    # Right chapter label & Testnet badge
    ops += draw_text(1460, 44, chapter_label, size=18, fill=GOLD, font=FONT_MONO, gravity="NorthEast", kerning=1.5)
    # Wait: with NorthEast gravity, x is offset from right edge! Let's place right-aligned cleanly.
    ops = ops[:-9]  # rebuild right side cleanly with NorthWest math or NorthEast offsets
    ops += draw_rect(1602, 34, 1848, 74, GOLD_FILL, GOLD_BORDER, sw=1.2, r=8)
    ops += draw_text(1624, 44, "PI NETWORK TESTNET", size=15, fill=GOLD, font=FONT_MONO, kerning=1.2)
    ops += draw_text(380, 45, chapter_label, size=16, fill=MUTED, font=FONT_MONO, gravity="NorthEast", kerning=1.5)
    return ops


def make_canvas(out_png: str, ops: list[str]) -> None:
    args = ["-size", "1920x1080", "xc:none"] + ops + [out_png]
    run_convert(args)


def prepare_cropped_assets() -> None:
    """Prepare rounded high-res image cutouts from authentic project visuals."""
    os.makedirs(f"{OUT_DIR}/media", exist_ok=True)

    # 1. Extract authentic live desktop + mobile screenshot area from midpoint thumbnail (x=960..1870, y=140..960)
    run_convert([
        "deliverables/midpoint-video/TRADE_CONNECT_PI_THUMBNAIL.png",
        "-crop", "920x820+960+145", "+repage",
        "-resize", "920x820!",
        f"{OUT_DIR}/media/real_app_showcase.png",
    ])

    # 2. Rounded BARQ STORE / electronics product showcase photo
    run_convert([
        "src/assets/images/merchant_store_electronics_1795186621175.jpg",
        "-resize", "860x420^", "-gravity", "center", "-extent", "860x420",
        "(", "+clone", "-alpha", "extract", "-draw", "fill black polygon 0,0 0,16 16,0 fill white circle 16,16 16,0",
        "(", "+clone", "-flip", ")", "-compose", "Multiply", "-composite",
        "(", "+clone", "-flop", ")", "-compose", "Multiply", "-composite", ")",
        "-alpha", "off", "-compose", "CopyOpacity", "-composite",
        f"{OUT_DIR}/media/barq_product_photo.png",
    ])

    # 3. Rounded WooCommerce / Hardware connector visual
    run_convert([
        "src/assets/images/woocommerce_integration_visual_1795186621869.jpg",
        "-resize", "680x380^", "-gravity", "center", "-extent", "680x380",
        "(", "+clone", "-alpha", "extract", "-draw", "fill black polygon 0,0 0,16 16,0 fill white circle 16,16 16,0",
        "(", "+clone", "-flip", ")", "-compose", "Multiply", "-composite",
        "(", "+clone", "-flop", ")", "-compose", "Multiply", "-composite", ")",
        "-alpha", "off", "-compose", "CopyOpacity", "-composite",
        f"{OUT_DIR}/media/woo_connector_photo.png",
    ])

    # 4. Rounded hero commerce network visual for Vision / Architecture accent
    run_convert([
        "src/assets/images/hero_commerce_network_1795186621856.jpg",
        "-resize", "760x340^", "-gravity", "center", "-extent", "760x340",
        "(", "+clone", "-alpha", "extract", "-draw", "fill black polygon 0,0 0,16 16,0 fill white circle 16,16 16,0",
        "(", "+clone", "-flip", ")", "-compose", "Multiply", "-composite",
        "(", "+clone", "-flop", ")", "-compose", "Multiply", "-composite", ")",
        "-alpha", "off", "-compose", "CopyOpacity", "-composite",
        f"{OUT_DIR}/media/hero_network_photo.png",
    ])


def build_scene_01_intro() -> None:
    # Layer 1: Emblem + Brand Title
    ops1 = []
    ops1 += draw_rect(916, 232, 1004, 320, GOLD_FILL, GOLD_DEEP, sw=2.5, r=18)
    ops1 += draw_text(0, 245, "π", size=54, fill=GOLD, font=FONT_BOLD, gravity="North")
    ops1 += draw_text(0, 355, "TRADE CONNECT PI", size=92, fill=WHITE, font=FONT_BOLD, gravity="North", kerning=6)
    ops1 += draw_text(0, 476, "GLOBAL PI COMMERCE", size=34, fill=GOLD, font=FONT_BOLD, gravity="North", kerning=7)
    make_canvas(f"{OUT_DIR}/01_l1.png", ops1)

    # Layer 2: Gold divider + Tagline + Metadata footer
    ops2 = []
    ops2 += ["-fill", "none", "-stroke", GOLD_DEEP, "-strokewidth", "2", "-draw", "line 760,552 1160,552"]
    ops2 += draw_text(0, 588, "Connecting Global Commerce Through Pi.", size=40, fill=WHITE, font=FONT_REG, gravity="North", kerning=1)
    ops2 += draw_rect(470, 706, 1450, 766, "rgba(11,13,18,0.82)", GOLD_BORDER, sw=1.2, r=10)
    ops2 += draw_text(0, 725, "OFFICIAL PI NETWORK TESTNET SUBMISSION   ·   DEVELOPED BY FARHAN FAIZ", size=18, fill=MUTED, font=FONT_MONO, gravity="North", kerning=1.2)
    make_canvas(f"{OUT_DIR}/01_l2.png", ops2)


def build_scene_02_vision() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("02 · GLOBAL VISION")
    ops1 += draw_text(88, 138, "THE VISION", size=18, fill=GOLD, font=FONT_MONO, kerning=3)
    ops1 += draw_text(88, 174, "One Connected Commerce Ecosystem", size=54, fill=WHITE, font=FONT_BOLD)
    ops1 += draw_text(88, 246, "Unifying fragmented marketplaces, storefronts, and verified Pi Testnet payments.", size=24, fill=MUTED, font=FONT_REG)
    make_canvas(f"{OUT_DIR}/02_l1.png", ops1)

    # Layer 2: 4 Pillar Cards (Left column)
    ops2 = []
    pillars = [
        ("01", "Buyers & Custom Quote Workflows", "Browse verified listings or request custom supplier quotes in Pi."),
        ("02", "Merchants & Unified Storefronts", "Manage catalogs, orders, fulfillment, and disputes in one portal."),
        ("03", "WooCommerce & REST API Bridge", "Connect existing online stores with server-verified Pi checkout."),
        ("04", "Verified Pi Testnet Payments", "Non-custodial Pi SDK v2.0 lifecycle with cryptographic verification."),
    ]
    y = 316
    for num, title, desc in pillars:
        ops2 += draw_rect(88, y, 916, y + 126, CARD_BG, CARD_BORDER, sw=1.3, r=14)
        ops2 += draw_rect(112, y + 26, 172, y + 86, GOLD_FILL, GOLD_BORDER, sw=1.3, r=10)
        ops2 += draw_text(127, y + 40, num, size=24, fill=GOLD, font=FONT_MONO)
        ops2 += draw_text(196, y + 26, title, size=25, fill=WHITE, font=FONT_BOLD)
        ops2 += draw_text(196, y + 66, desc, size=19, fill=MUTED, font=FONT_REG)
        y += 146
    make_canvas(f"{OUT_DIR}/02_l2.png", ops2)

    # Layer 3: Right Architectural Hub-and-Spoke Ecosystem Diagram
    ops3 = []
    ops3 += draw_rect(970, 316, 1832, 880, CARD_BG_STRONG, GOLD_BORDER, sw=1.5, r=18)
    ops3 += draw_text(1008, 344, "ECOSYSTEM ARCHITECTURE", size=17, fill=GOLD, font=FONT_MONO, kerning=2.5)
    # Hub center at (1401, 610)
    cx, cy = 1401, 610
    spokes = [
        (1145, 456, "BUYERS", "Discovery & Receipts"),
        (1657, 456, "MERCHANTS", "Portal & Accounting"),
        (1145, 764, "WOOCOMMERCE", "Plugin & REST API"),
        (1657, 764, "PI TESTNET", "SDK v2.0 & Explorer"),
    ]
    # Connecting gold vectors
    for sx, sy, _, _ in spokes:
        ops3 += ["-fill", "none", "-stroke", GOLD_DEEP, "-strokewidth", "2.2", "-draw", f"line {cx},{cy} {sx},{sy}"]
    # Outer subtle orbit ring
    ops3 += ["-fill", "none", "-stroke", "rgba(212,175,55,0.22)", "-strokewidth", "1.5", "-draw", f"circle {cx},{cy} {cx},{cy-175}"]
    # Central Hub
    ops3 += draw_rect(cx - 122, cy - 64, cx + 122, cy + 64, "rgba(18,24,38,0.98)", GOLD_DEEP, sw=2.4, r=18)
    ops3 += draw_text(cx - 14, cy - 46, "π", size=34, fill=GOLD, font=FONT_BOLD)
    ops3 += draw_text(cx - 98, cy + 2, "TRADE CONNECT PI", size=18, fill=WHITE, font=FONT_BOLD, kerning=1.2)
    ops3 += draw_text(cx - 82, cy + 29, "CORE COMMERCE HUB", size=13, fill=GOLD, font=FONT_MONO)
    # Spoke nodes
    for sx, sy, label, sub in spokes:
        ops3 += draw_rect(sx - 134, sy - 50, sx + 134, sy + 50, "rgba(15,21,34,0.96)", CARD_BORDER, sw=1.5, r=14)
        ops3 += draw_text(sx - 110, sy - 28, label, size=20, fill=WHITE, font=FONT_BOLD, kerning=1)
        ops3 += draw_text(sx - 110, sy + 6, sub, size=16, fill=MUTED, font=FONT_REG)
    make_canvas(f"{OUT_DIR}/02_l3.png", ops3)


def build_scene_03a_marketplace() -> None:
    # Layer 1: Header + Left Title & Live URL
    ops1 = draw_header("03 · LIVE APPLICATION")
    ops1 += draw_text(88, 136, "LIVE TESTNET PLATFORM", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 172, "Global Pi Marketplace", size=54, fill=WHITE, font=FONT_BOLD)
    ops1 += draw_text(88, 240, "Desktop & mobile Pi Browser experience.", size=24, fill=MUTED, font=FONT_REG)
    ops1 += draw_rect(88, 294, 650, 344, GOLD_FILL, GOLD_BORDER, sw=1.3, r=10)
    ops1 += draw_text(112, 309, "LIVE:  https://testnet.pi-trade-connect.site", size=19, fill=GOLD, font=FONT_MONO)
    make_canvas(f"{OUT_DIR}/03a_l1.png", ops1)

    # Layer 2: 6 Commerce Categories (Left 2x3 grid)
    ops2 = []
    ops2 += draw_text(88, 382, "SIX CORE COMMERCE CATEGORIES", size=16, fill=DIM, font=FONT_MONO, kerning=2.2)
    cats = [
        ("Electronics & Hardware", "Verified consumer & studio tech"),
        ("Retail & Goods", "Global storefront shopping"),
        ("Digital Products", "Instant digital fulfillment"),
        ("B2B & Freelance", "Professional service quotes"),
        ("Booking & Reservations", "Appointments & hospitality"),
        ("Wholesale Supply", "Bulk B2B merchant sourcing"),
    ]
    for i, (name, sub) in enumerate(cats):
        col = i % 2
        row = i // 2
        x1 = 88 + col * 392
        y1 = 420 + row * 144
        ops2 += draw_rect(x1, y1, x1 + 372, y1 + 124, CARD_BG, CARD_BORDER, sw=1.2, r=14)
        ops2 += ["-fill", GOLD_DEEP, "-stroke", "none", "-draw", f"roundrectangle {x1+18},{y1+24} {x1+24},{y1+98} 3,3"]
        ops2 += draw_text(x1 + 40, y1 + 26, name, size=22, fill=WHITE, font=FONT_BOLD)
        ops2 += draw_text(x1 + 40, y1 + 64, sub, size=17, fill=MUTED, font=FONT_REG)
    make_canvas(f"{OUT_DIR}/03a_l2.png", ops2)

    # Layer 3: Genuine Desktop + Mobile App Screenshot Frame (Right side)
    # Build frame canvas then composite real_app_showcase.png onto it
    ops3 = []
    ops3 += draw_rect(908, 146, 1848, 888, CARD_BG_STRONG, GOLD_BORDER, sw=1.6, r=20)
    ops3 += draw_text(938, 170, "ACTUAL DEPLOYED APPLICATION  ·  DESKTOP & MOBILE RESPONSIVE", size=15, fill=GOLD, font=FONT_MONO, kerning=1.5)
    make_canvas(f"{OUT_DIR}/03a_l3_base.png", ops3)
    run_convert([
        f"{OUT_DIR}/03a_l3_base.png",
        f"{OUT_DIR}/media/real_app_showcase.png",
        "-geometry", "880x670+938+204",
        "-composite",
        f"{OUT_DIR}/03a_l3.png",
    ])


def build_scene_03b_barq_buyer() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("03 · LIVE APPLICATION")
    ops1 += draw_text(88, 136, "LIVE STOREFRONT & BUYER CHECKOUT", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 172, "BARQ STORE & Server-Locked Pricing", size=52, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/03b_l1.png", ops1)

    # Layer 2: Authentic Live Testnet Storefront Card (Left) + photo composite
    ops2 = []
    ops2 += draw_rect(88, 256, 996, 884, CARD_BG_STRONG, GOLD_BORDER, sw=1.6, r=18)
    ops2 += draw_rect(118, 284, 344, 326, GOLD_FILL, GOLD_BORDER, sw=1.2, r=8)
    ops2 += draw_text(136, 296, "LIVE TESTNET STORE", size=15, fill=GOLD, font=FONT_MONO, kerning=1.2)
    ops2 += draw_text(740, 296, "SKU: TCPI-TEST-001", size=16, fill=MUTED, font=FONT_MONO)
    # Photo slot y: 344..704 -> 848x360
    ops2 += draw_text(118, 728, "BARQ STORE  ·  Electronics & Hardware", size=20, fill=GOLD, font=FONT_BOLD)
    ops2 += draw_text(118, 762, "TRADE CONNECT PI Demo Product", size=34, fill=WHITE, font=FONT_BOLD)
    ops2 += draw_text(118, 812, "Global Delivery  ·  Verified Pi Testnet Catalog Listing", size=19, fill=MUTED, font=FONT_REG)
    ops2 += draw_rect(760, 756, 964, 838, GOLD_FILL, GOLD_DEEP, sw=1.8, r=12)
    ops2 += draw_text(786, 770, "PRICE (TESTNET)", size=13, fill=GOLD, font=FONT_MONO)
    ops2 += draw_text(786, 794, "1.00 Test-Pi", size=26, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/03b_l2_base.png", ops2)
    run_convert([
        f"{OUT_DIR}/03b_l2_base.png",
        f"{OUT_DIR}/media/barq_product_photo.png",
        "-geometry", "848x356+118+344",
        "-composite",
        f"{OUT_DIR}/03b_l2.png",
    ])

    # Layer 3: Buyer Safeguard Cards (Right)
    ops3 = []
    cards = [
        ("01", "Server-Locked Totals & Fees", "Product subtotal (1.00 Pi) and transparent 1.5% platform service fee are locked server-side before Pi Wallet approval."),
        ("02", "Idempotency-Key Protection", "Every order creation request requires an Idempotency-Key header, eliminating duplicate orders on network retries."),
        ("03", "Pi Browser & Mobile Ready", "Responsive buyer checkout built for Pi SDK v2.0 authentication and verified Test-Pi receipts."),
    ]
    y = 256
    for num, title, body in cards:
        ops3 += draw_rect(1044, y, 1832, y + 190, CARD_BG, CARD_BORDER, sw=1.4, r=16)
        ops3 += draw_rect(1072, y + 26, 1134, y + 76, GOLD_FILL, GOLD_BORDER, sw=1.3, r=10)
        ops3 += draw_text(1088, y + 38, num, size=22, fill=GOLD, font=FONT_MONO)
        ops3 += draw_text(1156, y + 34, title, size=27, fill=WHITE, font=FONT_BOLD)
        # Wrapped 2 lines cleanly
        if num == "01":
            ops3 += draw_text(1072, y + 100, "Product subtotal and transparent 1.5% service fee are", size=20, fill=MUTED)
            ops3 += draw_text(1072, y + 132, "calculated and locked server-side prior to approval.", size=20, fill=MUTED)
        elif num == "02":
            ops3 += draw_text(1072, y + 100, "Mandatory Idempotency-Key enforcement guarantees", size=20, fill=MUTED)
            ops3 += draw_text(1072, y + 132, "safe retries without duplicate orders or charges.", size=20, fill=MUTED)
        else:
            ops3 += draw_text(1072, y + 100, "Native Pi SDK v2.0 integration with buyer receipts,", size=20, fill=MUTED)
            ops3 += draw_text(1072, y + 132, "order history, and direct Testnet TX verification.", size=20, fill=MUTED)
        y += 218
    make_canvas(f"{OUT_DIR}/03b_l3.png", ops3)


def build_scene_04a_payment_flow() -> None:
    # Layer 1: Header + Headline + 3-Phase Lifecycle Bar
    ops1 = draw_header("04 · PI PAYMENT VERIFICATION")
    ops1 += draw_text(88, 134, "OFFICIAL PI SDK v2.0 LIFECYCLE", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 170, "Server-Verified Test-Pi Payment Flow", size=52, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/04a_l1.png", ops1)

    # Layer 2: 3-Phase Stepper (CREATE -> APPROVE -> COMPLETE)
    ops2 = []
    steps = [
        ("PHASE 01", "CREATE", "Order locked server-side & Pi Wallet modal opens"),
        ("PHASE 02", "APPROVE", "Server verifies amount & calls Pi /approve API"),
        ("PHASE 03", "COMPLETE", "On-chain TXID verified & recorded atomically"),
    ]
    for i, (tag, name, desc) in enumerate(steps):
        x1 = 88 + i * 604
        x2 = x1 + 540
        ops2 += draw_rect(x1, 256, x2, 392, CARD_BG_STRONG, GOLD_BORDER if i == 2 else CARD_BORDER, sw=1.6, r=16)
        ops2 += draw_text(x1 + 26, 276, tag, size=15, fill=GOLD, font=FONT_MONO, kerning=2)
        ops2 += draw_text(x1 + 26, 304, name, size=30, fill=WHITE, font=FONT_BOLD)
        ops2 += draw_text(x1 + 26, 348, desc, size=18, fill=MUTED)
        if i < 2:
            ax = x2 + 12
            ops2 += ["-fill", "none", "-stroke", GOLD_DEEP, "-strokewidth", "2.5", "-draw", f"line {ax},324 {ax+40},324"]
            ops2 += ["-fill", GOLD_DEEP, "-stroke", "none", "-draw", f"polygon {ax+36},316 {ax+50},324 {ax+36},332"]
    make_canvas(f"{OUT_DIR}/04a_l2.png", ops2)

    # Layer 3: Real Verified Testnet Order Evidence Panel
    ops3 = []
    ops3 += draw_rect(88, 434, 1832, 882, CARD_BG_STRONG, GOLD_BORDER, sw=1.8, r=18)
    ops3 += draw_text(124, 464, "VERIFIED PI NETWORK TESTNET PAYMENT RECORD  (REAL ORDER EVIDENCE)", size=17, fill=GOLD, font=FONT_MONO, kerning=2)
    ops3 += draw_rect(1556, 454, 1796, 496, EMERALD_FILL, EMERALD_BORDER, sw=1.3, r=8)
    ops3 += draw_text(1582, 466, "U2A PAYMENT VERIFIED", size=15, fill=EMERALD, font=FONT_MONO)

    # 4 Big Metric Boxes inside the record
    metrics = [
        ("ORDER REFERENCE", "PTC-MXN04B8Z-034C", WHITE, "BARQ STORE · TCPI-TEST-001"),
        ("VERIFIED BUYER PAYMENT", "1.000 Test-Pi", EMERALD, "Completed User-to-App (U2A)"),
        ("PLATFORM SERVICE FEE", "0.015 Pi  (1.5%)", GOLD, "Recorded Platform Commission"),
        ("SELLER ACCRUED LEDGER", "0.985 Pi  (Unpaid)", AMBER, "On-Chain Payout: 0 Pi (A2U Off)"),
    ]
    for i, (k, v, col, sub) in enumerate(metrics):
        mx1 = 124 + i * 422
        mx2 = mx1 + 402
        ops3 += draw_rect(mx1, 526, mx2, 710, "rgba(18,24,38,0.92)", CARD_BORDER, sw=1.2, r=14)
        ops3 += draw_text(mx1 + 22, 550, k, size=14, fill=MUTED, font=FONT_MONO, kerning=1.2)
        ops3 += draw_text(mx1 + 22, 590, v, size=29 if i > 0 else 25, fill=col, font=FONT_BOLD)
        ops3 += draw_text(mx1 + 22, 654, sub, size=16, fill=DIM, font=FONT_REG)

    # Honest disclaimer footer bar inside panel
    ops3 += draw_rect(124, 742, 1796, 846, "rgba(245,158,11,0.09)", AMBER_BORDER, sw=1.2, r=12)
    ops3 += draw_text(152, 764, "HONEST ACCOUNTING DISTINCTION", size=15, fill=AMBER, font=FONT_MONO, kerning=1.8)
    ops3 += draw_text(152, 794, "Verified Buyer Payment (1.0 Test-Pi) is recorded on Pi Testnet. Seller Accrued Net (0.985 Pi) is an unpaid ledger balance — NOT an on-chain payout.", size=20, fill=WHITE)
    make_canvas(f"{OUT_DIR}/04a_l3.png", ops3)


def build_scene_04b_reconciliation() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("04 · PI PAYMENT VERIFICATION")
    ops1 += draw_text(88, 136, "CRYPTOGRAPHIC AUDIT & RECONCILIATION", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 172, "Independent Block Explorer Verification", size=52, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/04b_l1.png", ops1)

    # Layer 2: Left Cryptographic Evidence Card (honestly framed data card, NOT a fake screenshot)
    ops2 = []
    ops2 += draw_rect(88, 260, 1084, 882, CARD_BG_STRONG, GOLD_BORDER, sw=1.6, r=18)
    ops2 += draw_text(124, 294, "VERIFIED TESTNET TRANSACTION IDENTIFIERS", size=16, fill=GOLD, font=FONT_MONO, kerning=2)

    fields = [
        ("NETWORK ENVIRONMENT", "Pi Network Testnet (testnet_live · Sandbox Mode)", None),
        ("ORDER REFERENCE", "PTC-MXN04B8Z-034C", None),
        ("PI PAYMENT ID", "nmf4d4HPKpvdTH96Jf8KyksihCzM", None),
        ("BLOCKCHAIN TXID (FULL 64-CHAR HASH)", "980934e7d0ba3e0d66a25b26810939b0", "ce4b446296a00c12329d07e05b9eadfc"),
        ("OFFICIAL PI TESTNET EXPLORER LINK", "blockexplorer.minepi.com/testnet/tx/980934e7...eadfc", None),
    ]
    y = 338
    for label, val, val2 in fields:
        box_h = 104 if val2 else 78
        ops2 += draw_rect(124, y, 1048, y + box_h, "rgba(18,24,38,0.92)", CARD_BORDER, sw=1.1, r=10)
        ops2 += draw_text(146, y + 12, label, size=13, fill=DIM, font=FONT_MONO, kerning=1.5)
        color = EMERALD if ("TXID" in label or "PAYMENT ID" in label) else (GOLD if "EXPLORER" in label else WHITE)
        ops2 += draw_text(146, y + 36, val, size=20, fill=color, font=FONT_MONO)
        if val2:
            ops2 += draw_text(146, y + 66, val2, size=20, fill=color, font=FONT_MONO)
        y += box_h + 18
    make_canvas(f"{OUT_DIR}/04b_l2.png", ops2)

    # Layer 3: Right Reconciliation Capabilities
    ops3 = []
    items = [
        ("BUYER RECEIPT DETAILS", "Transparent Receipt Modal", "Buyers inspect Payment ID, TXID, and open the official Pi Testnet Block Explorer with one click."),
        ("SERVER RECONCILIATION API", "Self-Healing Sync Controls", "Both buyer and merchant Reconcile actions query Pi's server API to finalize interrupted payments."),
        ("SYNCHRONIZED ORDER STATE", "Single Source of Truth", "Payment verification atomically updates order receipts, inventory, and merchant fulfillment status."),
    ]
    y = 260
    for tag, title, desc in items:
        ops3 += draw_rect(1124, y, 1832, y + 190, CARD_BG, CARD_BORDER, sw=1.4, r=16)
        ops3 += draw_text(1156, y + 26, tag, size=14, fill=GOLD, font=FONT_MONO, kerning=1.8)
        ops3 += draw_text(1156, y + 54, title, size=27, fill=WHITE, font=FONT_BOLD)
        if "Buyer" in desc:
            ops3 += draw_text(1156, y + 104, "Buyers inspect Payment ID, TXID, and launch the", size=19, fill=MUTED)
            ops3 += draw_text(1156, y + 134, "official Pi Testnet Block Explorer in one click.", size=19, fill=MUTED)
        elif "Both" in desc:
            ops3 += draw_text(1156, y + 104, "Buyer and merchant Reconcile controls re-query", size=19, fill=MUTED)
            ops3 += draw_text(1156, y + 134, "Pi APIs to recover stalled or interrupted flows.", size=19, fill=MUTED)
        else:
            ops3 += draw_text(1156, y + 104, "Server verification atomically updates receipts,", size=19, fill=MUTED)
            ops3 += draw_text(1156, y + 134, "order status, and merchant fulfillment records.", size=19, fill=MUTED)
        y += 216
    make_canvas(f"{OUT_DIR}/04b_l3.png", ops3)


def build_scene_05a_merchant_accounting() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("05 · MERCHANT ECOSYSTEM")
    ops1 += draw_text(88, 134, "MERCHANT PORTAL ARCHITECTURE", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 170, "Five-Card Transparent Accounting Model", size=52, fill=WHITE, font=FONT_BOLD)
    ops1 += draw_text(88, 238, "Architecture overview of how the Merchant Dashboard separates verified payments, fees, accrued balances, and payouts.", size=22, fill=MUTED)
    make_canvas(f"{OUT_DIR}/05a_l1.png", ops1)

    # Layer 2: 5 Accounting Cards across two clean rows (3 top + 2 wide bottom)
    ops2 = []
    top_cards = [
        ("01 · TOTAL ORDERS", "Order Pipeline", "Live tracking with manual Refresh &", "30-second Auto-Refresh polling", WHITE, CARD_BORDER),
        ("02 · VERIFIED BUYER GROSS", "1.000 Test-Pi", "Verified User-to-App buyer payments", "completed on Pi Network Testnet", EMERALD, EMERALD_BORDER),
        ("03 · PLATFORM COMMISSION", "0.015 Pi (1.5%)", "Transparent platform service fee —", "automatically reversed on refunds", GOLD, GOLD_BORDER),
    ]
    for i, (k, v, sub1, sub2, col, bcol) in enumerate(top_cards):
        x1 = 88 + i * 592
        x2 = x1 + 560
        ops2 += draw_rect(x1, 300, x2, 526, CARD_BG_STRONG, bcol, sw=1.5, r=16)
        ops2 += draw_text(x1 + 28, 328, k, size=15, fill=MUTED, font=FONT_MONO, kerning=1.5)
        ops2 += draw_text(x1 + 28, 376, v, size=40, fill=col, font=FONT_BOLD)
        ops2 += draw_text(x1 + 28, 448, sub1, size=18, fill=MUTED)
        ops2 += draw_text(x1 + 28, 476, sub2, size=18, fill=MUTED)
    make_canvas(f"{OUT_DIR}/05a_l2.png", ops2)

    # Layer 3: Bottom 2 Critical Distinction Cards (Accrued Unpaid vs Verified On-Chain Payouts)
    ops3 = []
    ops3 += draw_rect(88, 558, 944, 868, CARD_BG_STRONG, AMBER_BORDER, sw=1.8, r=16)
    ops3 += draw_text(120, 588, "04 · ACCRUED NET LEDGER (UNPAID)", size=16, fill=AMBER, font=FONT_MONO, kerning=1.5)
    ops3 += draw_text(120, 636, "0.985 Pi  ·  Ledger Balance", size=42, fill=AMBER, font=FONT_BOLD)
    ops3 += draw_text(120, 710, "Net seller entitlement accrued from verified Test-Pi orders.", size=21, fill=WHITE)
    ops3 += draw_text(120, 744, "Clearly marked UNPAID — never presented as a transferred payout.", size=20, fill=MUTED)
    ops3 += draw_rect(120, 792, 510, 836, AMBER_FILL, AMBER_BORDER, sw=1.1, r=8)
    ops3 += draw_text(140, 805, "STATUS: ACCRUED · NOT TRANSFERRED", size=15, fill=AMBER, font=FONT_MONO)

    ops3 += draw_rect(976, 558, 1832, 868, CARD_BG_STRONG, GOLD_BORDER, sw=1.8, r=16)
    ops3 += draw_text(1008, 588, "05 · VERIFIED SELLER PAYOUTS (ON-CHAIN ONLY)", size=16, fill=GOLD, font=FONT_MONO, kerning=1.5)
    ops3 += draw_text(1008, 636, "0.000 Pi  ·  A2U Disabled", size=42, fill=WHITE, font=FONT_BOLD)
    ops3 += draw_text(1008, 710, "Counts strictly verified on-chain App-to-User TXIDs only.", size=21, fill=WHITE)
    ops3 += draw_text(1008, 744, "Automated A2U payouts remain disabled pending Pi KYB approval.", size=20, fill=MUTED)
    ops3 += draw_rect(1008, 792, 1464, 836, GOLD_FILL, GOLD_BORDER, sw=1.1, r=8)
    ops3 += draw_text(1028, 805, "GUARDRAIL: CUSTODIAL A2U PAYOUTS OFF", size=15, fill=GOLD, font=FONT_MONO)
    make_canvas(f"{OUT_DIR}/05a_l3.png", ops3)


def build_scene_05b_ledger_integrity() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("05 · MERCHANT ECOSYSTEM")
    ops1 += draw_text(88, 136, "OPERATIONS, REFUNDS & INTEGRATIONS", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 172, "Ledger Integrity & Storefront Connectors", size=52, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/05b_l1.png", ops1)

    # Layer 2: Left 3 Operational Control Cards
    ops2 = []
    ops_cards = [
        ("A2U SAFETY GUARDRAIL", "Automated Payouts Responsibly Disabled", "custodialA2uPayoutsEnabled = false on Testnet until official Pi KYB and eligibility are granted.", AMBER),
        ("REFUND REVERSAL ENGINE", "Atomic Commission & Ledger Adjustments", "When a refund is verified, platform commission and unpaid seller ledger entries reverse automatically.", EMERALD),
        ("WORKSPACE CONTROLS", "Fulfillment, Disputes & Live Polling", "Manage order shipping, buyer disputes, and 30-second Auto-Refresh from one unified portal.", GOLD),
    ]
    y = 262
    for tag, title, desc, col in ops_cards:
        ops2 += draw_rect(88, y, 1086, y + 188, CARD_BG_STRONG, CARD_BORDER, sw=1.4, r=16)
        ops2 += ["-fill", col, "-stroke", "none", "-draw", f"roundrectangle 110,{y+26} 116,{y+162} 3,3"]
        ops2 += draw_text(138, y + 26, tag, size=14, fill=col, font=FONT_MONO, kerning=2)
        ops2 += draw_text(138, y + 54, title, size=27, fill=WHITE, font=FONT_BOLD)
        if "custodialA2u" in desc:
            ops2 += draw_text(138, y + 104, "Automated Pi A2U transfers stay strictly disabled on Testnet", size=20, fill=MUTED)
            ops2 += draw_text(138, y + 134, "pending official Pi Network KYB and payout eligibility.", size=20, fill=MUTED)
        elif "refund" in desc:
            ops2 += draw_text(138, y + 104, "Verified refund resolutions automatically reverse recorded", size=20, fill=MUTED)
            ops2 += draw_text(138, y + 134, "commission and unpaid seller ledger entries without drift.", size=20, fill=MUTED)
        else:
            ops2 += draw_text(138, y + 104, "Track orders, review disputes, and stay current with", size=20, fill=MUTED)
            ops2 += draw_text(138, y + 134, "on-demand Refresh Orders and 30-second Auto-Refresh.", size=20, fill=MUTED)
        y += 214
    make_canvas(f"{OUT_DIR}/05b_l2.png", ops2)

    # Layer 3: Right WooCommerce & REST API Card + genuine visual
    ops3 = []
    ops3 += draw_rect(1126, 262, 1832, 878, CARD_BG_STRONG, GOLD_BORDER, sw=1.6, r=18)
    ops3 += draw_text(1156, 290, "EXTERNAL STOREFRONT CONNECTORS", size=16, fill=GOLD, font=FONT_MONO, kerning=2)
    ops3 += draw_text(1156, 326, "WooCommerce & REST API", size=30, fill=WHITE, font=FONT_BOLD)
    # Photo slot y: 382..718 -> 646x336
    ops3 += draw_text(1156, 742, "•  Official WooCommerce Pi Gateway Plugin", size=20, fill=WHITE)
    ops3 += draw_text(1156, 780, "•  HMAC-SHA256 Signed Webhook Verification", size=20, fill=WHITE)
    ops3 += draw_text(1156, 818, "•  Scoped Merchant API Keys & Order Sync", size=20, fill=MUTED)
    make_canvas(f"{OUT_DIR}/05b_l3_base.png", ops3)
    run_convert([
        f"{OUT_DIR}/05b_l3_base.png",
        f"{OUT_DIR}/media/woo_connector_photo.png",
        "-geometry", "646x336+1156+382",
        "-composite",
        f"{OUT_DIR}/05b_l3.png",
    ])


def build_scene_06_tech_security() -> None:
    # Layer 1: Header + Headline
    ops1 = draw_header("06 · TECHNOLOGY & SECURITY")
    ops1 += draw_text(88, 134, "SECURITY-FIRST ENGINEERING", size=18, fill=GOLD, font=FONT_MONO, kerning=2.8)
    ops1 += draw_text(88, 170, "Architecture, Security & Future Expansion", size=52, fill=WHITE, font=FONT_BOLD)
    make_canvas(f"{OUT_DIR}/06_l1.png", ops1)

    # Layer 2: Left 2x2 Security & Stack Grid
    ops2 = []
    grid = [
        ("EDGE INFRASTRUCTURE", "Cloudflare Workers + D1", "Global Hono API runtime with relational D1 ledger,", "strict CSP, HSTS, and CORS origin isolation."),
        ("STRONG AUTHENTICATION", "Passkeys, 2FA & Pi OAuth", "WebAuthn passkeys, TOTP 2FA with recovery codes,", "HttpOnly sessions, and CSRF token validation."),
        ("NON-CUSTODIAL GUARDRAILS", "Strict Testnet Separation", "Zero stored wallet passphrases or private keys;", "Testnet & Mainnet flags isolated by architecture."),
        ("CRYPTOGRAPHIC AUDIT", "Signed Webhooks & Logs", "HMAC-SHA256 webhooks, idempotency locks,", "rate limiting, and hash-chained audit logs."),
    ]
    for i, (tag, title, l1, l2) in enumerate(grid):
        col = i % 2
        row = i // 2
        x1 = 88 + col * 548
        y1 = 266 + row * 316
        ops2 += draw_rect(x1, y1, x1 + 522, y1 + 290, CARD_BG_STRONG, CARD_BORDER, sw=1.4, r=16)
        ops2 += draw_rect(x1 + 26, y1 + 26, x1 + 290, y1 + 60, GOLD_FILL, GOLD_BORDER, sw=1.0, r=7)
        ops2 += draw_text(x1 + 40, y1 + 36, tag, size=14, fill=GOLD, font=FONT_MONO, kerning=1.2)
        ops2 += draw_text(x1 + 26, y1 + 88, title, size=29, fill=WHITE, font=FONT_BOLD)
        ops2 += draw_text(x1 + 26, y1 + 148, l1, size=20, fill=MUTED)
        ops2 += draw_text(x1 + 26, y1 + 180, l2, size=20, fill=MUTED)
        ops2 += ["-fill", "none", "-stroke", "rgba(212,175,55,0.28)", "-strokewidth", "1", "-draw", f"line {x1+26},{y1+238} {x1+496},{y1+238}"]
        ops2 += draw_text(x1 + 26, y1 + 252, "VERIFIED ON TESTNET BUILD", size=13, fill=EMERALD, font=FONT_MONO, kerning=1.5)
    make_canvas(f"{OUT_DIR}/06_l2.png", ops2)

    # Layer 3: Right Future Expansion Roadmap Card
    ops3 = []
    ops3 += draw_rect(1204, 266, 1832, 872, CARD_BG_STRONG, GOLD_BORDER, sw=1.7, r=18)
    ops3 += draw_text(1238, 300, "FUTURE EXPANSION ROADMAP", size=17, fill=GOLD, font=FONT_MONO, kerning=2)
    ops3 += draw_text(1238, 336, "Responsible Path Forward", size=30, fill=WHITE, font=FONT_BOLD)
    steps = [
        ("01", "Expanded Storefront Plugins", "Broader e-commerce CMS & merchant integrations"),
        ("02", "Enhanced Merchant Analytics", "Richer catalog, logistics & invoice tooling"),
        ("03", "Pi KYB & Payout Eligibility", "Formal compliance review before any A2U activation"),
        ("04", "Mainnet Readiness Review", "Strict security verification prior to Mainnet"),
    ]
    y = 398
    for num, title, desc in steps:
        ops3 += draw_rect(1238, y, 1798, y + 82, "rgba(18,24,38,0.90)", CARD_BORDER, sw=1.1, r=12)
        ops3 += draw_text(1258, y + 16, num, size=20, fill=GOLD, font=FONT_MONO)
        ops3 += draw_text(1306, y + 14, title, size=20, fill=WHITE, font=FONT_BOLD)
        ops3 += draw_text(1306, y + 46, desc, size=15, fill=MUTED)
        y += 96
    ops3 += draw_rect(1238, 796, 1798, 842, GOLD_FILL, GOLD_BORDER, sw=1.1, r=8)
    ops3 += draw_text(1262, 810, "CURRENT STAGE: PI NETWORK TESTNET ONLY", size=15, fill=GOLD, font=FONT_MONO, kerning=1.1)
    make_canvas(f"{OUT_DIR}/06_l3.png", ops3)


def build_scene_07_closing() -> None:
    # Layer 1: Centered Emblem + Brand Title
    ops1 = []
    ops1 += draw_rect(916, 212, 1004, 300, GOLD_FILL, GOLD_DEEP, sw=2.5, r=18)
    ops1 += draw_text(0, 225, "π", size=54, fill=GOLD, font=FONT_BOLD, gravity="North")
    ops1 += draw_text(0, 334, "TRADE CONNECT PI", size=92, fill=WHITE, font=FONT_BOLD, gravity="North", kerning=6)
    ops1 += draw_text(0, 456, "GLOBAL PI COMMERCE", size=34, fill=GOLD, font=FONT_BOLD, gravity="North", kerning=7)
    make_canvas(f"{OUT_DIR}/07_l1.png", ops1)

    # Layer 2: Taglines + Testnet Disclosure + Website/Author Footer
    ops2 = []
    ops2 += ["-fill", "none", "-stroke", GOLD_DEEP, "-strokewidth", "2", "-draw", "line 740,530 1180,530"]
    ops2 += draw_text(0, 566, "Built to connect buyers, merchants, and the Pi ecosystem.", size=36, fill=WHITE, font=FONT_REG, gravity="North")
    ops2 += draw_rect(646, 652, 1274, 712, GOLD_FILL, GOLD_DEEP, sw=1.6, r=10)
    ops2 += draw_text(0, 670, "DEMONSTRATED ON PI NETWORK TESTNET", size=21, fill=GOLD, font=FONT_MONO, gravity="North", kerning=2.2)
    ops2 += draw_text(0, 766, "https://testnet.pi-trade-connect.site   ·   Developed by Farhan Faiz", size=22, fill=MUTED, font=FONT_MONO, gravity="North", kerning=1)
    make_canvas(f"{OUT_DIR}/07_l2.png", ops2)


def main():
    print("Preparing genuine cropped media assets...")
    prepare_cropped_assets()
    print("Rendering 1080p motion graphic layers for all 10 scenes...")
    build_scene_01_intro()
    build_scene_02_vision()
    build_scene_03a_marketplace()
    build_scene_03b_barq_buyer()
    build_scene_04a_payment_flow()
    build_scene_04b_reconciliation()
    build_scene_05a_merchant_accounting()
    build_scene_05b_ledger_integrity()
    build_scene_06_tech_security()
    build_scene_07_closing()
    print("All 1080p motion graphic layers generated successfully in", OUT_DIR)


if __name__ == "__main__":
    main()
