import * as THREE from 'three';

export type JerseyPattern =
  | 'onyva'
  | 'visma'
  | 'uae'
  | 'lidlTrek'
  | 'alpecin'
  | 'quickStep'
  | 'efPink'
  | 'redBull'
  | 'ineos'
  | 'picnicPostNL'
  | 'fdj'
  | 'decathlon'
  | 'bahrain'
  | 'movistar'
  | 'unoX'
  | 'astana';

export interface ProKitDef {
  id: JerseyPattern;
  code: string;
  teamName: string;
  jerseyHex: number;
  jerseyCss: string;
  sleeveHex: number;
  accentHex: number;
  secondaryHex: number;
  bibHex: number;
  helmetHex: number;
  frameHex: number;
  shoeHex: number;
  sockHex: number;
}

export interface RiderKit extends ProKitDef {
  skinHex: number;
}

export const PLAYER_KIT_DEF: ProKitDef = {
  id: 'onyva',
  code: 'ONYVA',
  teamName: 'Onyva Eindhoven',
  jerseyHex: 0x0c4a6e,
  jerseyCss: '#0ea5e9',
  sleeveHex: 0x0ea5e9,
  accentHex: 0xf97316,
  secondaryHex: 0x38bdf8,
  bibHex: 0x0f172a,
  helmetHex: 0xf8fafc,
  frameHex: 0x0ea5e9,
  shoeHex: 0xf8fafc,
  sockHex: 0xf8fafc,
};

export const PRO_TEAM_KITS: readonly ProKitDef[] = [
  {
    id: 'visma',
    code: 'TVL',
    teamName: 'Visma–Lease a Bike',
    jerseyHex: 0xfacc15,
    jerseyCss: '#facc15',
    sleeveHex: 0x111827,
    accentHex: 0x111827,
    secondaryHex: 0xeab308,
    bibHex: 0x111827,
    helmetHex: 0xfacc15,
    frameHex: 0x18181b,
    shoeHex: 0xf8fafc,
    sockHex: 0xfacc15,
  },
  {
    id: 'uae',
    code: 'UAD',
    teamName: 'UAE Team Emirates XRG',
    jerseyHex: 0xf8fafc,
    jerseyCss: '#f8fafc',
    sleeveHex: 0x111827,
    accentHex: 0xdc2626,
    secondaryHex: 0x16a34a,
    bibHex: 0x111827,
    helmetHex: 0xf8fafc,
    frameHex: 0xe2e8f0,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'lidlTrek',
    code: 'LTK',
    teamName: 'Lidl–Trek',
    jerseyHex: 0x1d4ed8,
    jerseyCss: '#dc2626',
    sleeveHex: 0x1e3a8a,
    accentHex: 0xdc2626,
    secondaryHex: 0xfacc15,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0xdc2626,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'alpecin',
    code: 'APC',
    teamName: 'Alpecin–Deceuninck',
    jerseyHex: 0x1e3a5f,
    jerseyCss: '#2563eb',
    sleeveHex: 0x1e3a5f,
    accentHex: 0xf8fafc,
    secondaryHex: 0xdc2626,
    bibHex: 0x172554,
    helmetHex: 0xf8fafc,
    frameHex: 0x1e40af,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'quickStep',
    code: 'SOQ',
    teamName: 'Soudal Quick-Step',
    jerseyHex: 0x1d4ed8,
    jerseyCss: '#1d4ed8',
    sleeveHex: 0x1e3a8a,
    accentHex: 0xf8fafc,
    secondaryHex: 0xdc2626,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x2563eb,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'efPink',
    code: 'EFE',
    teamName: 'EF Education–EasyPost',
    jerseyHex: 0xec4899,
    jerseyCss: '#ec4899',
    sleeveHex: 0xdb2777,
    accentHex: 0xfde047,
    secondaryHex: 0x18181b,
    bibHex: 0x18181b,
    helmetHex: 0xec4899,
    frameHex: 0xec4899,
    shoeHex: 0xf8fafc,
    sockHex: 0xec4899,
  },
  {
    id: 'redBull',
    code: 'RBH',
    teamName: 'Red Bull–BORA–hansgrohe',
    jerseyHex: 0x172554,
    jerseyCss: '#1e3a8a',
    sleeveHex: 0xf1f5f9,
    accentHex: 0xdc2626,
    secondaryHex: 0xfacc15,
    bibHex: 0x0f172a,
    helmetHex: 0x1e293b,
    frameHex: 0x1e293b,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'ineos',
    code: 'IGD',
    teamName: 'INEOS Grenadiers',
    jerseyHex: 0x111827,
    jerseyCss: '#ea580c',
    sleeveHex: 0xea580c,
    accentHex: 0xea580c,
    secondaryHex: 0x991b1b,
    bibHex: 0x09090b,
    helmetHex: 0xea580c,
    frameHex: 0x18181b,
    shoeHex: 0x18181b,
    sockHex: 0x111827,
  },
  {
    id: 'picnicPostNL',
    code: 'TPP',
    teamName: 'Team Picnic–PostNL',
    jerseyHex: 0x0f172a,
    jerseyCss: '#f97316',
    sleeveHex: 0x0f172a,
    accentHex: 0xf97316,
    secondaryHex: 0xf8fafc,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x1e293b,
    shoeHex: 0xf8fafc,
    sockHex: 0xf97316,
  },
  {
    id: 'fdj',
    code: 'GFC',
    teamName: 'Groupama–FDJ',
    jerseyHex: 0xf8fafc,
    jerseyCss: '#3b82f6',
    sleeveHex: 0x1d4ed8,
    accentHex: 0xdc2626,
    secondaryHex: 0x1d4ed8,
    bibHex: 0x1e3a8a,
    helmetHex: 0xf8fafc,
    frameHex: 0x1d4ed8,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'decathlon',
    code: 'DCT',
    teamName: 'Decathlon AG2R',
    jerseyHex: 0x0284c7,
    jerseyCss: '#0284c7',
    sleeveHex: 0x1e3a8a,
    accentHex: 0xf8fafc,
    secondaryHex: 0x38bdf8,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x0284c7,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'bahrain',
    code: 'TBV',
    teamName: 'Bahrain Victorious',
    jerseyHex: 0xf8fafc,
    jerseyCss: '#f43f5e',
    sleeveHex: 0x14b8a6,
    accentHex: 0xe11d48,
    secondaryHex: 0x14b8a6,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x2dd4bf,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'movistar',
    code: 'MOV',
    teamName: 'Movistar Team',
    jerseyHex: 0x1e3a8a,
    jerseyCss: '#0ea5e9',
    sleeveHex: 0x1e3a8a,
    accentHex: 0x38bdf8,
    secondaryHex: 0xf8fafc,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x0369a1,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
  {
    id: 'unoX',
    code: 'UXM',
    teamName: 'Uno-X Mobility',
    jerseyHex: 0xfacc15,
    jerseyCss: '#ef4444',
    sleeveHex: 0xdc2626,
    accentHex: 0xdc2626,
    secondaryHex: 0x18181b,
    bibHex: 0x18181b,
    helmetHex: 0xfacc15,
    frameHex: 0xdc2626,
    shoeHex: 0xf8fafc,
    sockHex: 0xfacc15,
  },
  {
    id: 'astana',
    code: 'XAT',
    teamName: 'XDS Astana',
    jerseyHex: 0x06b6d4,
    jerseyCss: '#06b6d4',
    sleeveHex: 0x0891b2,
    accentHex: 0xfacc15,
    secondaryHex: 0x0f172a,
    bibHex: 0x0f172a,
    helmetHex: 0xf8fafc,
    frameHex: 0x06b6d4,
    shoeHex: 0xf8fafc,
    sockHex: 0xf8fafc,
  },
];

export const ALL_PRO_KITS: readonly ProKitDef[] = [PLAYER_KIT_DEF, ...PRO_TEAM_KITS];

function hexCss(hex: number): string {
  return `#${hex.toString(16).padStart(6, '0')}`;
}

/**
 * Generate a 256x256 wrapped jersey CanvasTexture for a CapsuleGeometry torso.
 * UV convention on Three.js CapsuleGeometry:
 *   v = 0 (bottom / waist) .. v = 1 (top / neck collar) -> canvas y = 256..0
 *   u = 0..1 wraps around circumference; u ≈ 0.25 is back (+Z after -0.92 X pitch), u ≈ 0.75 is chest (-Z).
 * Drawing symmetric front & back panels at u = 0.25 (x = 64) and u = 0.75 (x = 192) ensures the
 * recognizable pro-team pattern reads cleanly from both chase (back) and echelon/side angles.
 */
export function createProJerseyTexture(kit: ProKitDef): THREE.CanvasTexture {
  const w = 256;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const base = hexCss(kit.jerseyHex);
  const accent = hexCss(kit.accentHex);
  const sec = hexCss(kit.secondaryHex);

  // Base fill
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, w, h);

  // Team-specific recognizable WorldTour graphics
  switch (kit.id) {
    case 'visma': {
      // Black lower back/waist fade + subtle honeycomb hex grid + bold black chest/back band
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 178, w, 78);
      ctx.strokeStyle = 'rgba(17, 24, 39, 0.28)';
      ctx.lineWidth = 2;
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 10; col++) {
          const cx = col * 28 + (row % 2) * 14;
          const cy = 44 + row * 19;
          ctx.beginPath();
          for (let k = 0; k < 6; k++) {
            const a = (k * Math.PI) / 3;
            const px = cx + Math.cos(a) * 10;
            const py = cy + Math.sin(a) * 10;
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.stroke();
        }
      }
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 96, w, 34);
      break;
    }
    case 'uae': {
      // Crisp white jersey with UAE flag bands (red, green, black) across mid-torso & black side panels
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 0, 22, h);
      ctx.fillRect(114, 0, 28, h);
      ctx.fillRect(w - 22, 0, 22, h);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 96, w, 12);
      ctx.fillStyle = '#16a34a';
      ctx.fillRect(0, 108, w, 10);
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 118, w, 14);
      break;
    }
    case 'lidlTrek': {
      // Iconic Mondrian color blocks: navy top, bright yellow upper-mid, bold red lower-mid, navy waist
      ctx.fillStyle = '#1e3a8a';
      ctx.fillRect(0, 0, w, 78);
      ctx.fillStyle = '#facc15';
      ctx.fillRect(0, 78, w, 36);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 114, w, 58);
      ctx.fillStyle = '#1e3a8a';
      ctx.fillRect(0, 172, w, 84);
      // Bold vertical Mondrian accent bars
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(122, 78, 12, 94);
      ctx.fillRect(0, 78, 6, 94);
      break;
    }
    case 'alpecin': {
      // Denim blue texture + bold white horizontal sponsor bar + thin red trim
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      for (let y = 0; y < h; y += 6) ctx.fillRect(0, y, w, 2);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 94, w, 38);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 132, w, 8);
      break;
    }
    case 'quickStep': {
      // Royal blue upper, crisp white lower half with red accent bar
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 126, w, 72);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 118, w, 10);
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 198, w, 58);
      break;
    }
    case 'efPink': {
      // Hot pink with bold yellow & dark geometric diagonal slashes
      ctx.fillStyle = '#fde047';
      ctx.beginPath();
      ctx.moveTo(0, 150);
      ctx.lineTo(w, 86);
      ctx.lineTo(w, 114);
      ctx.lineTo(0, 178);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#18181b';
      ctx.fillRect(0, 0, w, 34);
      ctx.fillRect(0, 198, w, 58);
      break;
    }
    case 'redBull': {
      // White upper back/shoulders, deep navy torso, bold yellow sun & red racing slash
      ctx.fillStyle = '#f1f5f9';
      ctx.fillRect(0, 0, w, 78);
      ctx.fillStyle = '#facc15';
      for (const cx of [64, 192]) {
        ctx.beginPath();
        ctx.arc(cx, 124, 24, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 116, w, 16);
      break;
    }
    case 'ineos': {
      // Dark navy/black with fiery orange-to-crimson vertical gradient on the back & chest
      const grad = ctx.createLinearGradient(0, 64, 0, 210);
      grad.addColorStop(0, '#111827');
      grad.addColorStop(0.45, '#991b1b');
      grad.addColorStop(0.85, '#ea580c');
      grad.addColorStop(1, '#111827');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 64, w, 146);
      break;
    }
    case 'picnicPostNL': {
      // Iconic Dutch twin vertical orange & white stripes down center of back and chest
      for (const cx of [64, 192]) {
        ctx.fillStyle = '#f97316';
        ctx.fillRect(cx - 16, 26, 12, 186);
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(cx + 4, 26, 12, 186);
      }
      break;
    }
    case 'fdj': {
      // Crisp white upper with royal blue & French red tricolore bands
      ctx.fillStyle = '#1d4ed8';
      ctx.fillRect(0, 108, w, 34);
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(0, 142, w, 26);
      ctx.fillStyle = '#1e3a8a';
      ctx.fillRect(0, 168, w, 88);
      break;
    }
    case 'decathlon': {
      // Sky-blue & deep navy diagonal split with crisp white chest/back bar
      ctx.fillStyle = '#1e3a8a';
      ctx.beginPath();
      ctx.moveTo(0, 130);
      ctx.lineTo(w, 60);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 98, w, 28);
      break;
    }
    case 'bahrain': {
      // Pearl white with crimson-orange chest/back block and bright teal lower band
      ctx.fillStyle = '#e11d48';
      ctx.fillRect(0, 88, w, 46);
      ctx.fillStyle = '#14b8a6';
      ctx.fillRect(0, 134, w, 32);
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 194, w, 62);
      break;
    }
    case 'movistar': {
      // Deep navy with iconic bright sky-blue "M" chevron on back and chest
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 12;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const cx of [64, 192]) {
        ctx.beginPath();
        ctx.moveTo(cx - 30, 148);
        ctx.lineTo(cx - 18, 88);
        ctx.lineTo(cx, 126);
        ctx.lineTo(cx + 18, 88);
        ctx.lineTo(cx + 30, 148);
        ctx.stroke();
      }
      break;
    }
    case 'unoX': {
      // Bold Scandinavian yellow & red diagonal split
      ctx.fillStyle = '#dc2626';
      ctx.beginPath();
      ctx.moveTo(0, 112);
      ctx.lineTo(w, 168);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'astana': {
      // Kazakh turquoise with golden-yellow geometric V stripes & dark lower back
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 186, w, 70);
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 7;
      for (const y0 of [94, 118]) {
        ctx.beginPath();
        ctx.moveTo(0, y0);
        ctx.lineTo(64, y0 + 22);
        ctx.lineTo(128, y0);
        ctx.lineTo(192, y0 + 22);
        ctx.lineTo(256, y0);
        ctx.stroke();
      }
      break;
    }
    case 'onyva':
    default: {
      // Onyva Eindhoven club kit: midnight navy + electric cyan upper + Dutch orange stripe
      ctx.fillStyle = sec;
      ctx.fillRect(0, 0, w, 92);
      ctx.fillStyle = accent;
      ctx.fillRect(0, 92, w, 20);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 112, w, 6);
      break;
    }
  }

  // Neck collar trim
  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  ctx.fillRect(0, 0, w, 22);

  // Three realistic rear jersey pockets at the lower back (around x = 64)
  ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
  ctx.fillRect(30, 184, 68, 34);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.lineWidth = 2;
  ctx.strokeRect(30, 184, 22, 34);
  ctx.strokeRect(53, 184, 22, 34);
  ctx.strokeRect(76, 184, 22, 34);

  // Subtle team code print on upper back & chest (legible in Chase & Echelon views)
  const darkText =
    kit.id === 'uae' ||
    kit.id === 'alpecin' ||
    kit.id === 'decathlon' ||
    kit.id === 'bahrain' ||
    kit.id === 'unoX';
  ctx.fillStyle = darkText ? '#0f172a' : '#f8fafc';
  ctx.font = 'bold 20px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const cx of [64, 192]) {
    ctx.fillText(kit.code, cx, 114);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
