import rawEnv from './data/onyva27-env.json';

export type BiomeType = 'forest' | 'farmland' | 'urban' | 'airport' | 'heath';

export interface RouteTownSign {
  s: number;
  name: string;
}

export interface RouteRoadLabel {
  s: number;
  name: string;
}

export interface RouteWaterCrossing {
  s: number;
  name: string;
  isCanal: boolean;
}

export interface RouteLandmark {
  kind: 'church' | 'windmill' | 'windturbine' | 'tower' | 'airport';
  name: string;
  s: number;
  lateral: number;
}

export interface RouteEnvironment {
  stepM: number;
  biomes: BiomeType[];
  towns: RouteTownSign[];
  roads: RouteRoadLabel[];
  waters: RouteWaterCrossing[];
  landmarks: RouteLandmark[];
}

export const ROUTE_ENV: RouteEnvironment = rawEnv as RouteEnvironment;

/** Return the real TOP10NL biome at route distance `s` (metres). */
export function biomeAt(env: RouteEnvironment, s: number): BiomeType {
  const idx = Math.max(0, Math.min(env.biomes.length - 1, Math.round(s / env.stepM)));
  return env.biomes[idx] ?? 'farmland';
}

/** Street View shows a field opposite a wooded bank on these otherwise single-biome stretches. */
export function roadsideBiome(s: number, side: number): BiomeType {
  if (s >= 24391 && s < 24571) return side < 0 ? 'urban' : 'farmland';
  if ((s >= 36601 && s < 36841) || (s >= 38261 && s < 38511)) return side < 0 ? 'farmland' : 'forest';
  if (s >= 46071 && s < 46271) return side < 0 ? 'forest' : 'farmland';
  if (s >= 56761 && s < 57841) return 'airport';
  if (s >= 42941 && s < 43241) return 'forest';
  if (s >= 16621 && s < 16896) return side < 0 ? 'farmland' : 'forest';
  if ((s >= 19446 && s < 19571) || (s >= 20721 && s < 20846) || (s >= 29211 && s < 29331)) {
    return side < 0 ? 'forest' : 'farmland';
  }
  if (s >= 23736 && s < 23846) return 'urban';
  if ((s >= 23681 && s < 23736) || (s >= 14506 && s < 14596)) return side < 0 ? 'farmland' : 'urban';
  if (s >= 35601 && s < 35871) return 'farmland';
  if (s >= 43246 && s < 43371) return side < 0 ? 'forest' : 'farmland';
  if (s >= 52361 && s < 52536) return side < 0 ? 'farmland' : 'urban';
  return biomeAt(ROUTE_ENV, s);
}

/** Return the current town/village name and street name at route distance `s`. */
export function locationAt(
  env: RouteEnvironment,
  s: number,
): { town: string; road: string; biome: BiomeType; nearbyWater: string | null } {
  let town = env.towns[0]?.name ?? 'Eindhoven';
  for (let i = 0; i < env.towns.length; i++) {
    if (env.towns[i].s <= s) town = env.towns[i].name;
    else break;
  }

  let road = '';
  for (let i = 0; i < env.roads.length; i++) {
    if (env.roads[i].s <= s) road = env.roads[i].name;
    else break;
  }

  let nearbyWater: string | null = null;
  for (let i = 0; i < env.waters.length; i++) {
    if (Math.abs(env.waters[i].s - s) <= 180) {
      nearbyWater = env.waters[i].name;
      break;
    }
  }

  return { town, road, biome: biomeAt(env, s), nearbyWater };
}
