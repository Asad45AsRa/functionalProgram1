import path from 'node:path';
import { GlobalFonts, createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import QRCode from 'qrcode';

// Server copy of the dashboard's single payout certificate (frontend PayoutCertificate.tsx, drawPayoutCertificate),
// so the payout email can carry the certificate itself as a PNG. Keep the two drawings in step.
const ASSETS = path.join(process.cwd(), 'assets', 'certificate');
const W = 596;
const H = 336;
const SCALE = 2;
const FONT = 'NeueMontreal';

let assets: Promise<{ bg: Image; coin: Image; signature: Image }> | null = null;
export const loadAssets = () =>
  (assets ??= (async () => {
    GlobalFonts.registerFromPath(path.join(ASSETS, 'NeueMontreal-Regular.otf'), FONT);
    const [bg, coin, signature] = await Promise.all(['bg.svg', 'coin.png', 'signature.png'].map((f) => loadImage(path.join(ASSETS, f))));
    return { bg, coin, signature };
  })());

const EXPLORERS: Record<string, string> = {
  ARBITRUM: 'https://arbiscan.io/tx/',
  ETHEREUM: 'https://etherscan.io/tx/',
  ERC20: 'https://etherscan.io/tx/',
  BASE: 'https://basescan.org/tx/',
  POLYGON: 'https://polygonscan.com/tx/',
  BSC: 'https://bscscan.com/tx/',
  BEP20: 'https://bscscan.com/tx/',
  OPTIMISM: 'https://optimistic.etherscan.io/tx/',
  SOLANA: 'https://solscan.io/tx/',
  TRON: 'https://tronscan.org/#/transaction/',
  TRC20: 'https://tronscan.org/#/transaction/',
};

const dmy = (d: Date) => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface CertificateInput {
  amount: number; // trader share after the split
  accountLabel: string;
  name: string;
  avatar: string | null; // User.avatar, a preset path such as /images/affiliate-join/avatars/avatar-03.png
  joined: Date | null;
  issued: Date;
  txHash: string | null;
  network: string;
  lifetime?: boolean; // lifetime payouts certificate (no account tag or transaction)
}

// Presets only (auth schema allows /images/... paths); 80px copies live in assets/certificate/avatars
const loadAvatar = (src: string | null) => {
  const file = src?.match(/^\/images\/affiliate-join\/avatars\/(avatar-\d+\.png)$/)?.[1];
  return file ? loadImage(path.join(ASSETS, 'avatars', file)).catch(() => null) : Promise.resolve(null);
};

/** The single payout certificate as a PNG (1192x672). */
export async function renderPayoutCertificate(c: CertificateInput): Promise<Buffer> {
  const [{ bg, coin, signature }, avatar] = await Promise.all([loadAssets(), loadAvatar(c.avatar)]);
  const base = EXPLORERS[c.network.toUpperCase().replace(/[^A-Z0-9]/g, '')];
  const qr = await loadImage(await QRCode.toBuffer(c.txHash && base ? base + c.txHash : 'https://perpeye.xyz', { margin: 1, width: 50 * SCALE, color: { dark: '#000000', light: '#FFFFFF' } }));

  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = '#0F0F0F';
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(bg, 0, 0, W, H);
  // Figma "Payout Certificate": 18px side margins, coin centred at (434,197) with a 212px rim
  ctx.save();
  ctx.globalCompositeOperation = 'lighten';
  ctx.drawImage(coin, 254, 61, 350, 281);
  ctx.restore();
  // Below the light strip the artwork is drawn as is, so the bottom-right corner stays black (Figma) instead of the background glow
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(420, H);
  ctx.lineTo(W, 276);
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.clip();
  ctx.drawImage(coin, 254, 61, 350, 281);
  ctx.restore();

  const M = 18;
  const R = W - M;
  const text = (str: string, x: number, y: number, size: number, color: string | ReturnType<typeof ctx.createLinearGradient>, align: 'left' | 'right' | 'center' = 'left') => {
    ctx.font = `${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(str, x, y);
    return ctx.measureText(str).width;
  };

  // Account tag with a gold bar, QR (on-chain proof) under it
  if (c.lifetime) {
    ctx.drawImage(qr, R - 46, 20, 46, 46);
    text('LIFETIME PAYOUTS', M, 81, 8, '#C9B27A');
    text('CERTIFICATE OF ACHIEVEMENT', M, 99.5, 17, '#FFFFFF');
  } else {
    ctx.font = `6.5px ${FONT}`;
    const tagW = ctx.measureText(c.accountLabel).width + 10;
    const tagBg = ctx.createLinearGradient(R - tagW, 0, R, 0);
    tagBg.addColorStop(0, 'rgba(153,128,74,0.3)');
    tagBg.addColorStop(1, 'rgba(153,128,74,0)');
    ctx.fillStyle = tagBg;
    ctx.fillRect(R - tagW, 20, tagW, 12);
    ctx.fillStyle = '#99804A';
    ctx.fillRect(R - tagW, 20, 1, 12);
    text(c.accountLabel, R - 2, 28.5, 6.5, '#FFFFFF', 'right');
    ctx.drawImage(qr, R - 46, 38, 46, 46);
    text('PAYOUT CERTIFICATE', M, 99.5, 17, '#FFFFFF');

  }

  // Amount: white fading to gold
  const big = money(c.amount);
  let size = 66;
  ctx.font = `${size}px ${FONT}`;
  while (ctx.measureText(big).width > 300 && size > 24) ctx.font = `${--size}px ${FONT}`;
  const bigW = ctx.measureText(big).width;
  const gold = ctx.createLinearGradient(M, 0, M + bigW, 0);
  gold.addColorStop(0, '#FFFFFF');
  gold.addColorStop(0.35, '#FFFFFF');
  gold.addColorStop(1, '#99804A');
  text(big, M - 1, 173, size, gold);

  // Avatar (round) + name
  const ay = 202.5;
  const d = 19;
  if (avatar) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(M + d / 2, ay + d / 2, d / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(avatar, M, ay, d, d);
    ctx.restore();
  }
  text(c.name.toUpperCase(), avatar ? M + d + 4 : M, 218, 18.5, '#FFFFFF');

  const cols: [string, string][] = c.lifetime
    ? [['ISSUED', dmy(c.issued)]]
    : [
        ['JOINED', c.joined ? dmy(c.joined) : '—'],
        ['ISSUED', dmy(c.issued)],
      ];
  let x = M;
  cols.forEach(([label, value], i) => {
    const w = Math.max(text(label, x, 245.5, 7, 'rgba(255,255,255,0.5)'), text(value, x, 258, 9.5, '#FFFFFF'));
    if (i < cols.length - 1) {
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      ctx.fillRect(x + w + 11, 240, 0.5, 18.5);
    }
    x += w + 22;
  });

  if (c.txHash) {
    ctx.font = `5.8px ${FONT}`;
    const chipW = ctx.measureText('VERIFY ON-CHAIN').width + 17;
    ctx.fillStyle = 'rgba(28,183,90,0.12)';
    ctx.fillRect(M, 295.6, chipW, 10.7);
    ctx.fillStyle = '#1CB75A';
    ctx.fillRect(M, 295.6, 0.6, 10.7);
    ctx.beginPath();
    ctx.arc(M + 6, 301, 0.8, 0, Math.PI * 2);
    ctx.fill();
    text('VERIFY ON-CHAIN', M + 9.6, 303, 5.8, '#1CB75A');
    text(`TX ${c.txHash.slice(0, 6)}...${c.txHash.slice(-4)}`.toUpperCase(), M, 317, 6.5, 'rgba(255,255,255,0.5)');
  }
  // Founder signature over a thin line, title under it
  if (c.lifetime) ctx.drawImage(signature, M, 285, 60, (60 * 62) / 149);
  else {
    const sx = 90;
    const sw = 58.5;
    ctx.drawImage(signature, sx + 5, 285, 50, (50 * 62) / 149);
    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.fillRect(sx, 306.3, sw, 0.5);
    text('FOUNDER & CEO', sx + sw / 2, 317, 6.5, 'rgba(255,255,255,0.5)', 'center');
  }
  text('perpeye.xyz', R, 319.5, 8, '#FFFFFF', 'right');
  return canvas.encode('png');
}