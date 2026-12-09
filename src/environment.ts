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
