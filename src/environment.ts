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
  if (s >= 25420 && s < 25600) return side < 0 ? 'urban' : 'farmland';
  if ((s >= 37630 && s < 37870) || (s >= 39290 && s < 39540)) return side < 0 ? 'farmland' : 'forest';
  if (s >= 47100 && s < 47300) return side < 0 ? 'forest' : 'farmland';
  if (s >= 57790 && s < 58870) return 'airport';
  if (s >= 43970 && s < 44270) return 'forest';
  if (s >= 17650 && s < 17925) return side < 0 ? 'farmland' : 'forest';
  if ((s >= 20475 && s < 20600) || (s >= 21750 && s < 21875) || (s >= 30240 && s < 30360)) {
    return side < 0 ? 'forest' : 'farmland';
  }
  if (s >= 24765 && s < 24875) return 'urban';
  if ((s >= 24710 && s < 24765) || (s >= 15535 && s < 15625)) return side < 0 ? 'farmland' : 'urban';
  if (s >= 36630 && s < 36900) return 'farmland';
  if (s >= 44275 && s < 44400) return side < 0 ? 'forest' : 'farmland';
  if (s >= 53390 && s < 53565) return side < 0 ? 'farmland' : 'urban';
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
