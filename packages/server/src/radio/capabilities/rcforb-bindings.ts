import type {
  CapabilityCategory,
  CapabilityDescriptor,
  CapabilityState,
  CapabilityValue,
} from '@tx5dr/contracts';
import type { CapabilityDefinition, RadioCapabilityBindings } from './types.js';
import type { RcForbConnection } from '../connections/RcForbConnection.js';

/**
 * RCForb V7 的保守能力集合。
 *
 * 键名来自服务端 `post::buttons|dropdowns|sliders` 声明与实测状态；值语义由
 * 服务端驱动决定，这里只做透传，不猜测未声明的控制项。
 *
 * Mode/Filter 不在此列：它们走 getSupportedModes / getModeBandwidth 等一等方法，
 * 面板上的 radio_mode 只读展示由本文件的 radio_mode 绑定提供。
 */
interface BindingSpec {
  id: string;
  key: string;
  kind: 'button' | 'dropdown' | 'slider';
  category: CapabilityCategory;
  valueType: 'boolean' | 'number' | 'enum';
  readOnly?: boolean;
}

const BINDINGS: readonly BindingSpec[] = [
  { id: 'radio_mode', key: 'Mode', kind: 'dropdown', category: 'operation', valueType: 'enum', readOnly: true },
  { id: 'mode_bandwidth', key: 'Filter', kind: 'dropdown', category: 'operation', valueType: 'enum' },
  { id: 'split_enabled', key: 'Split', kind: 'button', category: 'operation', valueType: 'boolean' },
  { id: 'af_gain', key: 'AF Gain', kind: 'slider', category: 'audio', valueType: 'number' },
  { id: 'rf_power', key: 'RF Power', kind: 'slider', category: 'rf', valueType: 'number' },
  { id: 'mic_gain', key: 'Mic Gain', kind: 'slider', category: 'audio', valueType: 'number' },
  { id: 'nb', key: 'NB', kind: 'button', category: 'rf', valueType: 'boolean' },
  { id: 'nr', key: 'NR', kind: 'button', category: 'rf', valueType: 'boolean' },
  { id: 'attenuator', key: 'ATT', kind: 'button', category: 'rf', valueType: 'boolean' },
  { id: 'preamp', key: 'Pre', kind: 'button', category: 'rf', valueType: 'boolean' },
  { id: 'compressor', key: 'Proc', kind: 'button', category: 'rf', valueType: 'boolean' },
  { id: 'auto_notch', key: 'Notch', kind: 'button', category: 'rf', valueType: 'boolean' },
];

function toValue(spec: BindingSpec, raw: string | undefined): CapabilityValue | null {
  if (raw === undefined) return null;
  switch (spec.valueType) {
    case 'boolean': return raw === '1';
    case 'number': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    case 'enum': return raw;
  }
}

function toWire(spec: BindingSpec, value: CapabilityValue): string {
  switch (spec.valueType) {
    case 'boolean': return value === true || value === '1' || value === 1 ? '1' : '0';
    case 'number': return String(value);
    case 'enum': return String(value);
  }
}

/**
 * Protocol-neutral capability bindings for RCForb V7. The connection owns all
 * protocol details; this module only maps declared keys to the common model.
 */
export function createRcForbCapabilityBindings(connection: RcForbConnection): RadioCapabilityBindings {
  function descriptor(spec: BindingSpec): CapabilityDescriptor {
    const options = spec.valueType === 'enum'
      ? (connection.getOptions(spec.key) ?? []).map((value) => ({ value, label: value }))
      : undefined;
    const range = spec.valueType === 'number' ? connection.getNumericRange(spec.key) : undefined;
    return {
      id: spec.id,
      category: spec.category,
      valueType: spec.valueType,
      options: options && options.length > 0 ? options : undefined,
      range,
      readable: true,
      writable: spec.readOnly !== true,
      updateMode: 'event',
      labelI18nKey: `radio:capability.${spec.id}.label`,
      hasSurfaceControl: false,
    };
  }

  function state(spec: BindingSpec): CapabilityState {
    return {
      id: spec.id,
      supported: connection.isKeyAvailable(spec.key),
      availability: connection.isKeyAvailable(spec.key) ? 'available' : 'unknown',
      value: toValue(spec, connection.getRaw(spec.kind, spec.key)),
      updatedAt: Date.now(),
    };
  }

  function states(): CapabilityState[] {
    return BINDINGS.map(state);
  }

  const definitions: CapabilityDefinition[] = BINDINGS.map((spec) => ({
    id: spec.id,
    descriptor: descriptor(spec),
    resolveDescriptor: async () => descriptor(spec),
    probeSupport: async () => ({
      supported: connection.isKeyAvailable(spec.key),
      source: 'backend-declared' as const,
    }),
    readState: async () => {
      const s = state(spec);
      return { supported: s.supported, availability: s.availability, value: s.value };
    },
    ...(spec.readOnly === true ? {} : {
      write: async (_conn: unknown, value: CapabilityValue) => {
        await connection.setRawKey(spec.kind, spec.key, toWire(spec, value));
        return { value: toValue(spec, connection.getRaw(spec.kind, spec.key)) ?? undefined, confirmed: true };
      },
    }),
  }));

  return {
    definitions,
    groups: [],
    subscribe: (listener, descriptorsChanged) => {
      const lastOptions = new Map(BINDINGS.map((spec) => [spec.id, connection.getOptions(spec.key)] as const));
      const emit = () => {
        listener(states());
        let changed = false;
        for (const spec of BINDINGS) {
          const next = connection.getOptions(spec.key);
          const prev = lastOptions.get(spec.id);
          if (prev?.join('\u0000') !== next?.join('\u0000')) {
            lastOptions.set(spec.id, next);
            changed = true;
          }
        }
        if (changed) descriptorsChanged();
      };
      emit();
      return connection.onStateChange(emit);
    },
  };
}
