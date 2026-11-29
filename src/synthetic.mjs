import { PlanError } from './planner.mjs';
import { fieldLabel } from './registers.mjs';

/**
 * 合成相机：按寄存器字实现 w1c / w0c / read_clear / volatile 副作用。
 * 它接收“编译好的步骤”，负责像真机一样落字并回读，用来核对调参逻辑。
 */
export function createSyntheticDevice({ model, words = {}, supports = {}, name = null } = {}) {
  if (!model) throw new PlanError('E_DEVICE', '合成设备需要型号声明');
  const caps = {
    whole: true,
    masked: false,
    stage: true,
    commit: true,
    observe: true,
    ordinary: true,
    ...supports,
  };
  const regs = new Map();
  for (const [regName, value] of Object.entries(words)) {
    if (!model.registers.has(regName)) throw new PlanError('E_DEVICE', `合成设备没有寄存器 ${regName}`);
    regs.set(regName, BigInt(value) & model.registers.get(regName).wordMask);
  }
  for (const register of model.registers.values()) if (!regs.has(register.name)) regs.set(register.name, 0n);

  const eventLog = [];
  const hooks = { beforeWrite: [], afterWrite: [] };

  const device = {
    name: name ?? model.name,
    model,
    supports: caps,
    hooks,
    events: eventLog,

    snapshot() {
      const out = {};
      for (const [k, v] of regs) out[k] = Number(v);
      return out;
    },

    /** 设备侧事件：外部报警或人工置位，用于模拟“期间报告了新报警”。 */
    raise(registerName, mask) {
      const register = model.registers.get(registerName);
      regs.set(registerName, (regs.get(registerName) | (BigInt(mask) & register.wordMask)) & register.wordMask);
      eventLog.push({ op: 'raise', register: registerName, mask: Number(mask) });
      return device;
    },

    set(regName, value) {
      regs.set(regName, BigInt(value) & model.registers.get(regName).wordMask);
      return device;
    },

    /** 普通读取：先取到读值，再按 read_clear / volatile 清位。 */
    ordinaryRead(regName) {
      if (!caps.ordinary) throw new PlanError('E_NO_READBACK', `${device.name} 不支持普通读取`);
      const register = model.registers.get(regName);
      const before = regs.get(regName);
      let after = before;
      const cleared = [];
      for (const field of register.fields) {
        if (field.readKind === 'ordinary' && (before & field.mask) !== 0n) {
          after &= ~field.mask;
          cleared.push(field.name);
        }
      }
      regs.set(regName, after);
      eventLog.push({ op: 'ordinaryRead', register: regName, saw: Number(before), cleared });
      return { register: regName, value: Number(before), cleared };
    },

    observe() {
      if (!caps.observe) throw new PlanError('E_NO_READBACK', `${device.name} 不支持无副作用观察`);
      const out = {};
      for (const [k, v] of regs) out[k] = Number(v);
      eventLog.push({ op: 'observe', registers: out });
      return out;
    },

    stage(step) {
      if (!caps.stage) throw new PlanError('E_NO_WRITE_MODE', `${device.name} 不支持暂存`);
      eventLog.push({ op: 'stage', register: step.register, value: step.value, mask: step.mask, writePath: step.writePath });
      return { result: 'accepted' };
    },

    commit() {
      if (!caps.commit) throw new PlanError('E_NO_WRITE_MODE', `${device.name} 不支持组提交`);
      eventLog.push({ op: 'commit' });
      return { result: 'accepted' };
    },

    /**
     * 写入一步。whole 用整字；masked 只改 mask 内位。
     * 副作用按设备自己的规则发生：写入值里 w1c 位的 1、w0c 位的 0 都会清除。
     */
    write(step, { mode = null, clearBits = 0n } = {}) {
      const register = model.registers.get(step.register);
      const path = mode ?? step.writePath;
      if (path === 'masked' && !caps.masked) throw new PlanError('E_NO_WRITE_MODE', `${device.name} 不支持掩码写入`);
      if (path === 'whole' && !caps.whole) throw new PlanError('E_NO_WRITE_MODE', `${device.name} 不支持整字写入`);
      const before = regs.get(step.register);
      const incoming = BigInt(step.value) & register.wordMask;
      const mask = BigInt(step.mask);
      let next = path === 'masked'
        ? (before & ~mask) | (incoming & mask)
        : incoming;
      for (const hook of hooks.beforeWrite) hook({ device, step, before, next });
      // 写清除位：写入触发值时清 0；否则保持设备里的现有值，而不是把“不清除常量”写进去。
      for (const field of register.fields) {
        if (field.effect !== 'clear_on_write') continue;
        const written = path === 'whole' || (field.mask & mask) !== 0n;
        if (!written) {
          next = (next & ~field.mask) | (before & field.mask);
          continue;
        }
        const bit = (incoming & field.mask) >> BigInt(field.lo);
        const trigger =
          (field.write.clearsOn === 'write-1' && bit === 1n) ||
          (field.write.clearsOn === 'write-0' && bit === 0n);
        next = trigger ? next & ~field.mask : (next & ~field.mask) | (before & field.mask);
      }
      next &= ~BigInt(clearBits);
      next &= register.wordMask;
      regs.set(step.register, next);
      eventLog.push({
        op: 'write', register: step.register, path, wrote: Number(incoming), result: Number(next), before: Number(before),
      });
      for (const hook of hooks.afterWrite) hook({ device, step, before, after: next });
      return { result: 'accepted', register: step.register, value: Number(next) };
    },
  };
  return device;
}
