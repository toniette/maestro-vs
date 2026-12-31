export type MidiActionId =
  | "play_pause"
  | "panic_fade"
  | "next_song"
  | "prev_song"
  | "toggle_section_loop"
  | "jump_next_section"
  | "jump_prev_section";

export interface MidiActionMeta {
  id: MidiActionId;
  label: string;
  supportsMomentary?: boolean;
}

export const MIDI_ACTIONS: MidiActionMeta[] = [
  { id: "play_pause", label: "Reproduzir / Pausar" },
  { id: "panic_fade", label: "Pânico (fade de emergência)" },
  { id: "next_song", label: "Próxima música" },
  { id: "prev_song", label: "Música anterior" },
  { id: "toggle_section_loop", label: "Repetir parte atual", supportsMomentary: true },
  { id: "jump_next_section", label: "Ir para próxima parte" },
  { id: "jump_prev_section", label: "Ir para parte anterior" },
];

export type MidiMsgType = "cc" | "note" | "pc";

export interface MidiMapping {
  action: MidiActionId;
  deviceId: string | null; // null = Qualquer dispositivo
  channel: number; // 0..15
  msgType: MidiMsgType;
  control: number; // CC#, note#, or program#
  triggerMode?: "toggle" | "momentary";
}

export const MIDI_MAPPINGS_STORAGE_KEY = "maestro_midi_mappings_v1";
const BOUNCE_MS = 100;
const VALID_MIDI_ACTIONS = new Set<MidiActionId>(MIDI_ACTIONS.map((a) => a.id));
const VALID_MIDI_MSG_TYPES = new Set<MidiMsgType>(["cc", "note", "pc"]);

function isValidMidiMapping(entry: unknown): entry is MidiMapping {
  if (!entry || typeof entry !== "object") return false;
  const m = entry as Record<string, unknown>;
  if (typeof m.action !== "string" || !VALID_MIDI_ACTIONS.has(m.action as MidiActionId)) return false;
  if (m.deviceId !== null && typeof m.deviceId !== "string") return false;
  if (typeof m.channel !== "number" || !Number.isInteger(m.channel) || m.channel < 0 || m.channel > 15) {
    return false;
  }
  if (typeof m.msgType !== "string" || !VALID_MIDI_MSG_TYPES.has(m.msgType as MidiMsgType)) return false;
  if (typeof m.control !== "number" || !Number.isInteger(m.control) || m.control < 0 || m.control > 127) {
    return false;
  }
  if (m.triggerMode !== undefined && m.triggerMode !== "toggle" && m.triggerMode !== "momentary") {
    return false;
  }
  return true;
}

export function loadMidiMappings(): MidiMapping[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(MIDI_MAPPINGS_STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: MidiMapping[] = [];
    for (const item of parsed) {
      if (!isValidMidiMapping(item)) continue;
      valid.push({
        action: item.action,
        deviceId: item.deviceId,
        channel: item.channel,
        msgType: item.msgType,
        control: item.control,
        triggerMode:
          item.action === "toggle_section_loop"
            ? (item.triggerMode ?? "toggle")
            : undefined,
      });
    }
    return valid;
  } catch {
    return [];
  }
}

export function saveMidiMappings(mappings: MidiMapping[]): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MIDI_MAPPINGS_STORAGE_KEY, JSON.stringify(mappings));
    }
  } catch {
    // ignore
  }
}

export function formatMidiMappingLabel(m: MidiMapping): string {
  const ch = m.channel + 1;
  if (m.msgType === "pc") return `Programa ${m.control} (Canal ${ch})`;
  if (m.msgType === "cc") return `Controle ${m.control} (Canal ${ch})`;
  return `Nota ${m.control} (Canal ${ch})`;
}

interface ParsedMidiEvent {
  deviceId: string;
  channel: number;
  msgType: MidiMsgType;
  control: number;
  kind: "rising" | "falling";
}

interface MinimalMIDIMessageEvent {
  data: Uint8Array | number[] | null;
  target?: { id?: string } | null;
}

interface MinimalMIDIInput {
  id: string;
  name?: string | null;
  state?: string;
  onmidimessage: ((evt: MinimalMIDIMessageEvent) => void) | null;
}

interface MinimalMIDIAccess {
  inputs: { forEach: (cb: (val: MinimalMIDIInput, key: string) => void) => void };
  onstatechange: (() => void) | null;
}

export interface MidiControllerCallbacks {
  onAction: (action: MidiActionId, edge: "rising" | "falling") => void;
  onLearnCaptured?: (mapping: MidiMapping, replacedAction: MidiActionId | null) => void;
  onDevicesChanged?: (devices: Array<{ id: string; name: string }>) => void;
}

export class MidiController {
  private access: MinimalMIDIAccess | null = null;
  private mappings: MidiMapping[] = loadMidiMappings();
  private callbacks: MidiControllerCallbacks;
  private learningAction: MidiActionId | null = null;
  private ccPrevValues = new Map<string, number>();
  private lastTriggerMs = new Map<string, number>();
  private boundInputs = new Map<string, MinimalMIDIInput>();
  private activeMomentary = new Map<string, { deviceId: string; action: MidiActionId }>();
  private disposed = false;

  constructor(callbacks: MidiControllerCallbacks) {
    this.callbacks = callbacks;
  }

  getMappings(): MidiMapping[] {
    return this.mappings.map((m) => ({ ...m }));
  }

  setMappings(next: MidiMapping[]): void {
    this.mappings = next.map((m) => ({ ...m }));
    saveMidiMappings(this.mappings);
  }

  clearMapping(action: MidiActionId): MidiMapping[] {
    this.mappings = this.mappings.filter((m) => m.action !== action);
    saveMidiMappings(this.mappings);
    return this.getMappings();
  }

  updateMappingTriggerMode(action: MidiActionId, mode: "toggle" | "momentary"): MidiMapping[] {
    if (action !== "toggle_section_loop") return this.getMappings();
    this.mappings = this.mappings.map((m) => (m.action === action ? { ...m, triggerMode: mode } : m));
    saveMidiMappings(this.mappings);
    return this.getMappings();
  }

  startLearn(action: MidiActionId): void {
    this.learningAction = action;
  }

  cancelLearn(): void {
    this.learningAction = null;
  }

  getLearningAction(): MidiActionId | null {
    return this.learningAction;
  }

  isSupported(): boolean {
    return typeof navigator !== "undefined" && typeof (navigator as Navigator & { requestMIDIAccess?: unknown }).requestMIDIAccess === "function";
  }

  async init(): Promise<boolean> {
    if (this.disposed || !this.isSupported()) return false;
    try {
      const nav = navigator as Navigator & {
        requestMIDIAccess: (opts?: { sysex?: boolean }) => Promise<MinimalMIDIAccess>;
      };
      const acc = await nav.requestMIDIAccess({ sysex: false });
      if (this.disposed) return false;
      this.access = acc as unknown as MinimalMIDIAccess;
      this.rebindInputs();
      this.access.onstatechange = () => this.rebindInputs();
      return true;
    } catch {
      return false;
    }
  }

  attachAccessForTest(access: MinimalMIDIAccess): void {
    if (this.disposed) return;
    this.access = access;
    this.rebindInputs();
    this.access.onstatechange = () => this.rebindInputs();
  }

  private rebindInputs(): void {
    if (!this.access || this.disposed) return;
    const prevIds = new Set(this.boundInputs.keys());
    // Clear old handlers so hotplug never duplicates listeners
    for (const inp of this.boundInputs.values()) {
      inp.onmidimessage = null;
    }
    this.boundInputs.clear();

    const list: Array<{ id: string; name: string }> = [];
    this.access.inputs.forEach((inp, id) => {
      if (inp.state === "disconnected") return;
      this.boundInputs.set(id, inp);
      inp.onmidimessage = (evt) => this.handleRawMessage(id, evt.data);
      list.push({ id, name: inp.name || `Controlador ${list.length + 1}` });
    });

    // Prune stale CC state and release active momentary holds for disconnected devices
    for (const oldId of prevIds) {
      if (this.boundInputs.has(oldId)) continue;
      const prefix = `${oldId}:`;
      for (const ccKey of Array.from(this.ccPrevValues.keys())) {
        if (ccKey.startsWith(prefix)) {
          this.ccPrevValues.delete(ccKey);
        }
      }
    }
    for (const [momKey, entry] of Array.from(this.activeMomentary.entries())) {
      if (!this.boundInputs.has(entry.deviceId)) {
        this.activeMomentary.delete(momKey);
        this.callbacks.onAction(entry.action, "falling");
      }
    }

    this.callbacks.onDevicesChanged?.(list);
  }

  handleRawMessage(deviceId: string, data: Uint8Array | number[] | null, nowMs = Date.now()): void {
    if (!data || data.length < 2) return;
    const status = data[0] & 0xff;
    // Ignore System Realtime (0xF8..0xFF, e.g. Clock 0xF8, Active Sensing 0xFE)
    if (status >= 0xf8) return;

    const parsed = this.parseMessage(deviceId, data);
    if (!parsed) return;

    if (this.learningAction !== null) {
      if (parsed.kind !== "rising") return;
      const action = this.learningAction;
      this.learningAction = null;

      let replacedAction: MidiActionId | null = null;
      const next = this.mappings.filter((m) => {
        if (m.action === action) return false;
        const sameControl =
          m.msgType === parsed.msgType &&
          m.channel === parsed.channel &&
          m.control === parsed.control &&
          (m.deviceId === null || m.deviceId === parsed.deviceId);
        if (sameControl) {
          replacedAction = m.action;
          return false;
        }
        return true;
      });
      const created: MidiMapping = {
        action,
        deviceId: null, // Default "Qualquer dispositivo" so reconnecting on another USB port works
        channel: parsed.channel,
        msgType: parsed.msgType,
        control: parsed.control,
        triggerMode: action === "toggle_section_loop" ? "toggle" : undefined,
      };
      next.push(created);
      this.setMappings(next);
      this.callbacks.onLearnCaptured?.(created, replacedAction);
      return;
    }

    for (const m of this.mappings) {
      if (m.deviceId !== null && m.deviceId !== parsed.deviceId) continue;
      if (m.msgType !== parsed.msgType || m.channel !== parsed.channel || m.control !== parsed.control) continue;

      const isMomentaryLoop = m.action === "toggle_section_loop" && m.triggerMode === "momentary";
      const momKey = `${parsed.deviceId}:${m.action}:${m.msgType}:${m.channel}:${m.control}`;

      if (parsed.kind === "falling") {
        // Note Off / CC fall only applies to active momentary toggle_section_loop holds
        if (isMomentaryLoop && this.activeMomentary.has(momKey)) {
          this.activeMomentary.delete(momKey);
          this.callbacks.onAction(m.action, "falling");
        }
        continue;
      }

      if (isMomentaryLoop && this.activeMomentary.has(momKey)) {
        continue;
      }

      // 100ms per-binding bounce guard on rising edges
      const key = `${m.action}:${m.msgType}:${m.channel}:${m.control}`;
      const last = this.lastTriggerMs.get(key) ?? -Infinity;
      if (nowMs - last < BOUNCE_MS) continue;
      this.lastTriggerMs.set(key, nowMs);
      if (isMomentaryLoop) {
        this.activeMomentary.set(momKey, { deviceId: parsed.deviceId, action: m.action });
      }
      this.callbacks.onAction(m.action, "rising");
    }
  }

  private parseMessage(deviceId: string, data: Uint8Array | number[]): ParsedMidiEvent | null {
    const status = data[0] & 0xff;
    const type = status & 0xf0;
    const channel = status & 0x0f;

    if (type === 0xc0) {
      // Program Change (2 bytes)
      return {
        deviceId,
        channel,
        msgType: "pc",
        control: data[1] & 0x7f,
        kind: "rising",
      };
    }

    if (data.length < 3) return null;
    const d1 = data[1] & 0x7f;
    const d2 = data[2] & 0x7f;

    if (type === 0x90) {
      // Note On (vel === 0 treated as Note Off)
      return {
        deviceId,
        channel,
        msgType: "note",
        control: d1,
        kind: d2 > 0 ? "rising" : "falling",
      };
    }
    if (type === 0x80) {
      return { deviceId, channel, msgType: "note", control: d1, kind: "falling" };
    }
    if (type === 0xb0) {
      const ccKey = `${deviceId}:${channel}:${d1}`;
      const prev = this.ccPrevValues.get(ccKey) ?? 0;
      this.ccPrevValues.set(ccKey, d2);
      if ((prev <= 63 && d2 >= 64) || (prev === 127 && d2 === 127)) {
        return { deviceId, channel, msgType: "cc", control: d1, kind: "rising" };
      }
      if (prev >= 64 && d2 <= 63) {
        return { deviceId, channel, msgType: "cc", control: d1, kind: "falling" };
      }
      return null;
    }
    return null;
  }

  dispose(): void {
    this.disposed = true;
    for (const inp of this.boundInputs.values()) {
      inp.onmidimessage = null;
    }
    this.boundInputs.clear();
    this.ccPrevValues.clear();
    this.activeMomentary.clear();
    if (this.access) {
      this.access.onstatechange = null;
      this.access = null;
    }
  }
}
