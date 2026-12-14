import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GoogleGenAI } from '@google/genai';

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

export interface VoiceCueSpec {
  id: string;
  chapter: string;
  title: string;
  spokenText: string;
  subtitles: string[];
  leadInSec: number;
  tailOutSec: number;
}

const CUES: VoiceCueSpec[] = [
  {
    id: '01_intro',
    chapter: '01 · INTRODUCTION',
    title: 'Premium Introduction',
    spokenText:
      'Global commerce is ready for a simpler, more connected payment layer. Introducing TRADE CONNECT PI — Global Pi Commerce, built to connect buyers, merchants, and the Pi ecosystem.',
    subtitles: [
      'Global commerce is ready for a simpler,\nmore connected payment layer.',
      'Introducing TRADE CONNECT PI —\nGlobal Pi Commerce,',
      'built to connect buyers, merchants,\nand the Pi ecosystem.',
    ],
    leadInSec: 1.4,
    tailOutSec: 2.2,
  },
  {
    id: '02_vision',
    chapter: '02 · GLOBAL VISION',
    title: 'Global Vision & Connected Commerce',
    spokenText:
      'Today, buyers and merchants navigate fragmented marketplaces, disconnected tools, and costly payment friction. TRADE CONNECT PI brings buyers, merchants, suppliers, and existing storefronts into one unified commerce ecosystem — combining marketplace discovery, custom quote workflows, and WooCommerce integration with verified Pi Network Testnet payments.',
    subtitles: [
      'Today, buyers and merchants navigate fragmented marketplaces,\ndisconnected tools, and costly payment friction.',
      'TRADE CONNECT PI brings buyers, merchants, suppliers,\nand existing storefronts into one unified commerce ecosystem —',
      'combining marketplace discovery, custom quote workflows,\nand WooCommerce integration with verified Pi Testnet payments.',
    ],
    leadInSec: 1.0,
    tailOutSec: 1.6,
  },
  {
    id: '03a_marketplace',
    chapter: '03 · LIVE APPLICATION',
    title: 'Latest Live Application & Marketplace',
    spokenText:
      'Deployed live on Pi Testnet at testnet dot pi trade connect dot site, the responsive web and mobile platform serves six core commerce categories — from electronics and retail to digital products, freelance services, bookings, and wholesale supply.',
    subtitles: [
      'Deployed live on Pi Testnet at testnet.pi-trade-connect.site,',
      'the responsive web and mobile platform serves\nsix core commerce categories —',
      'from electronics and retail to digital products,\nfreelance services, bookings, and wholesale supply.',
    ],
    leadInSec: 1.0,
    tailOutSec: 1.4,
  },
  {
    id: '03b_barq_buyer',
    chapter: '03 · LIVE APPLICATION',
    title: 'BARQ STORE & Buyer Experience',
    spokenText:
      'In the live marketplace directory, buyers can explore storefronts like BARQ STORE and inspect listings such as the TRADE CONNECT PI Demo Product. Before checkout begins, pricing, platform fees, and idempotency keys are locked server-side to prevent duplicate orders.',
    subtitles: [
      'In the live marketplace directory, buyers explore storefronts\nlike BARQ STORE and the TRADE CONNECT PI Demo Product.',
      'Before checkout begins, pricing, platform fees, and idempotency keys\nare locked server-side to prevent duplicate orders.',
    ],
    leadInSec: 0.9,
    tailOutSec: 1.5,
  },
  {
    id: '04a_payment_flow',
    chapter: '04 · PI PAYMENT VERIFICATION',
    title: 'Verified Test-Pi Payment Flow',
    spokenText:
      'Every payment follows the official three-phase Pi SDK lifecycle: create, approve, and complete. On Pi Testnet, real order PTC MXN04B8Z 034C recorded a verified one Test-Pi user-to-app payment, complete with an immutable blockchain transaction ID.',
    subtitles: [
      'Every payment follows the official three-phase Pi SDK lifecycle:\ncreate, approve, and complete.',
      'On Pi Testnet, real order PTC-MXN04B8Z-034C recorded\na verified 1.0 Test-Pi User-to-App payment,',
      'complete with an immutable Pi Testnet\nblockchain transaction ID.',
    ],
    leadInSec: 1.0,
    tailOutSec: 1.3,
  },
  {
    id: '04b_reconciliation',
    chapter: '04 · PI PAYMENT VERIFICATION',
    title: 'Explorer Verification & Reconciliation',
    spokenText:
      'Both buyers and merchants can inspect the verified Pi Payment ID, independently verify the transaction on the official Pi Testnet Block Explorer, and trigger server-side reconciliation to keep order status and payment records accurately synchronized.',
    subtitles: [
      'Both buyers and merchants can inspect the verified Pi Payment ID\nand verify the transaction on the official Pi Testnet Block Explorer,',
      'and trigger server-side reconciliation to keep order status\nand payment records accurately synchronized.',
    ],
    leadInSec: 0.8,
    tailOutSec: 1.4,
  },
  {
    id: '05a_merchant_accounting',
    chapter: '05 · MERCHANT ECOSYSTEM',
    title: 'Merchant Workspace & Transparent Accounting',
    spokenText:
      'Inside the merchant workspace, accounting transparency is built into every metric. The overview cleanly separates verified buyer gross volume, the one point five percent platform service fee, accrued unpaid seller ledger balances, and verified on-chain seller payouts.',
    subtitles: [
      'Inside the merchant workspace,\naccounting transparency is built into every metric.',
      'The overview separates verified buyer gross volume,\nthe 1.5% platform service fee,',
      'accrued unpaid seller ledger balances,\nand verified on-chain seller payouts.',
    ],
    leadInSec: 0.9,
    tailOutSec: 1.2,
  },
  {
    id: '05b_ledger_integrity',
    chapter: '05 · MERCHANT ECOSYSTEM',
    title: 'Ledger Integrity, Refunds & Connectors',
    spokenText:
      'Unpaid accrued earnings are never presented as completed payouts. Automated App-to-User payouts remain responsibly disabled pending KYB eligibility, while refund reversals automatically adjust ledger entries alongside WooCommerce and REST API connectors.',
    subtitles: [
      'Unpaid accrued earnings are never presented as completed payouts.\nAutomated A2U payouts remain disabled pending KYB eligibility,',
      'while refund reversals automatically adjust ledger entries\nalongside WooCommerce and REST API connectors.',
    ],
    leadInSec: 0.8,
    tailOutSec: 1.4,
  },
  {
    id: '06_tech_security',
    chapter: '06 · TECHNOLOGY & SECURITY',
    title: 'Architecture, Security & Future Expansion',
    spokenText:
      'Engineered on Cloudflare Workers and D1, TRADE CONNECT PI enforces strict Testnet and Mainnet separation, WebAuthn passkeys, two-factor authentication, signed webhooks, and hash-chained audit logs. As development progresses, our roadmap focuses on broader storefront integrations and responsible Mainnet readiness review.',
    subtitles: [
      'Engineered on Cloudflare Workers and D1, TRADE CONNECT PI enforces\nstrict Testnet and Mainnet separation,',
      'WebAuthn passkeys, two-factor authentication,\nsigned webhooks, and hash-chained audit logs.',
      'Our roadmap focuses on broader storefront integrations\nand responsible Mainnet readiness review.',
    ],
    leadInSec: 0.9,
    tailOutSec: 1.5,
  },
  {
    id: '07_closing',
    chapter: '07 · OFFICIAL CLOSING',
    title: 'Official Closing',
    spokenText:
      'TRADE CONNECT PI — Global Pi Commerce. Built to connect buyers, merchants, and the Pi ecosystem. Demonstrated on Pi Network Testnet.',
    subtitles: [
      'TRADE CONNECT PI — Global Pi Commerce.',
      'Built to connect buyers, merchants,\nand the Pi ecosystem.',
      'Demonstrated on Pi Network Testnet.',
    ],
    leadInSec: 1.2,
    tailOutSec: 4.5,
  },
];

function probeDurationSec(filePath: string): number {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
    { encoding: 'utf8' }
  ).trim();
  return Number.parseFloat(out);
}

async function generateCue(cue: VoiceCueSpec, outDir: string): Promise<{ file: string; rawDuration: number }> {
  const outFile = path.join(outDir, `${cue.id}.wav`);
  if (fs.existsSync(outFile) && fs.statSync(outFile).size > 4096) {
    const rawDuration = probeDurationSec(outFile);
    console.log(`Cached ${cue.id}.wav -> ${rawDuration.toFixed(2)}s`);
    return { file: outFile, rawDuration };
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const response = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: cue.spokenText,
                speechMetadata: {
                  style:
                    'Calm, authoritative, refined executive fintech keynote narrator; warm deep voice, crisp enunciation, unhurried broadcast documentary pacing.',
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Charon' },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        throw new Error(`No audio data returned for ${cue.id}`);
      }
      const wavBuffer = Buffer.from(base64Audio, 'base64');
      fs.writeFileSync(outFile, wavBuffer);
      const rawDuration = probeDurationSec(outFile);
      console.log(`Generated ${cue.id}.wav -> ${rawDuration.toFixed(2)}s (${wavBuffer.length} bytes)`);
      // Respect Free Tier 3 RPM limit proactively
      await new Promise((r) => setTimeout(r, 21500));
      return { file: outFile, rawDuration };
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryMatch = msg.match(/retry in (\d+(?:\.\d+)?)s/i);
      const waitMs = retryMatch ? Math.ceil((Number.parseFloat(retryMatch[1]) + 2.5) * 1000) : 24000;
      console.warn(`Attempt ${attempt} rate-limited/failed for ${cue.id}; waiting ${(waitMs / 1000).toFixed(1)}s...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function main() {
  const outDir = path.resolve(process.cwd(), 'deliverables/final-video/audio/cues');
  fs.mkdirSync(outDir, { recursive: true });

  const results: Array<
    VoiceCueSpec & {
      audioFile: string;
      rawAudioDurationSec: number;
      audioDurationSec: number;
      tempoFactor: number;
      sceneStartSec: number;
      sceneDurationSec: number;
      voiceStartSec: number;
      voiceEndSec: number;
    }
  > = [];

  for (const cue of CUES) {
    const { file, rawDuration } = await generateCue(cue, outDir);
    results.push({
      ...cue,
      audioFile: file,
      rawAudioDurationSec: rawDuration,
      audioDurationSec: rawDuration,
      tempoFactor: 1.0,
      sceneStartSec: 0,
      sceneDurationSec: 0,
      voiceStartSec: 0,
      voiceEndSec: 0,
    });
  }

  // Compute exact timeline with 0.8s xfade transitions between scenes.
  // Strict target: 170.0s - 174.5s (2:50 - 2:54.5), cleanly inside 2:48 - 2:55!
  const XFADE_SEC = 0.8;
  const totalSpeechRaw = results.reduce((sum, r) => sum + r.rawAudioDurationSec, 0);
  const fixedPaddingRaw =
    results.reduce((sum, r) => sum + r.leadInSec + r.tailOutSec, 0) - XFADE_SEC * (results.length - 1);
  console.log(`Raw speech sum: ${totalSpeechRaw.toFixed(2)}s | Raw total: ${(totalSpeechRaw + fixedPaddingRaw).toFixed(2)}s`);

  // If speech + padding exceeds 173.5s, apply gentle uniform tempo adjustment (imperceptible <= 1.15x)
  let tempoFactor = 1.0;
  const TARGET_DURATION = 172.5; // 02:52.5 — dead center of 2:48-2:55!
  if (totalSpeechRaw + fixedPaddingRaw > 174.0) {
    const desiredSpeech = TARGET_DURATION - fixedPaddingRaw;
    tempoFactor = Number(Math.min(1.18, Math.max(1.0, totalSpeechRaw / desiredSpeech)).toFixed(4));
    console.log(`Applying gentle studio pacing polish tempoFactor=${tempoFactor}x`);
  }

  for (const r of results) {
    r.tempoFactor = tempoFactor;
    r.audioDurationSec = Number((r.rawAudioDurationSec / tempoFactor).toFixed(3));
  }

  const currentTotal =
    results.reduce((sum, r) => sum + r.leadInSec + r.audioDurationSec + r.tailOutSec, 0) -
    XFADE_SEC * (results.length - 1);

  // Fine-tune tailOutSec uniformly to hit 172.5s (+/- 0.2s)
  const deltaPerScene = (TARGET_DURATION - currentTotal) / results.length;
  for (const r of results) {
    r.tailOutSec = Math.max(0.85, Number((r.tailOutSec + deltaPerScene).toFixed(3)));
  }

  let cursor = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const sceneDur = Number((r.leadInSec + r.audioDurationSec + r.tailOutSec).toFixed(3));
    r.sceneStartSec = Number(cursor.toFixed(3));
    r.sceneDurationSec = sceneDur;
    r.voiceStartSec = Number((cursor + r.leadInSec).toFixed(3));
    r.voiceEndSec = Number((cursor + r.leadInSec + r.audioDurationSec).toFixed(3));
    cursor += i < results.length - 1 ? sceneDur - XFADE_SEC : sceneDur;
  }

  const totalDurationSec = Number(cursor.toFixed(3));
  const manifest = {
    xfadeSec: XFADE_SEC,
    tempoFactor,
    totalDurationSec,
    scenes: results,
  };

  const manifestPath = path.resolve(process.cwd(), 'deliverables/final-video/audio/voice_manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`Saved manifest -> ${manifestPath} | TOTAL DURATION: ${totalDurationSec.toFixed(2)}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
