import { appContext } from 'rapp';
import { GlassesScene, MobileScene } from './CodexScene';

export async function main(): Promise<void> {
  await Promise.all([
    appContext.runScene(GlassesScene, { on: 'glasses' }),
    appContext.runScene(MobileScene, { on: 'phone' }),
  ]);
}
