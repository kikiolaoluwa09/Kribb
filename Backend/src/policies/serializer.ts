import type { Role } from '../contracts/index.js';

export type Viewer = Role | 'owner' | 'staff' | 'public';

/**
 * Builds a serializer from an allow-list per viewer. A field not listed for a viewer is left out, so a new column
 * stays hidden until someone adds it here. `T` should be a view model, never a raw row.
 */
export const defineView = <T extends object>() =>
  <const L extends Partial<Record<Viewer, readonly (keyof T & string)[]>>>(allowed: L) =>
    <V extends keyof L & Viewer>(viewer: V, value: T): Pick<T, NonNullable<L[V]>[number]> =>
      Object.fromEntries((allowed[viewer] ?? []).map((f) => [f, value[f]])) as Pick<T, NonNullable<L[V]>[number]>;
