/**
 * N09：文件关联的启动钩子。
 *
 * 目标：用户**第一次打开**应用后，双击 `.md` 就能用本应用打开，
 * 不需要先去设置页找开关。但必须做到：
 *
 * 1. **绝不抢默认**。只把自己注册到「打开方式」列表里，
 *    用户原来的默认编辑器（VS Code / Typora）保持不变。
 * 2. **失败静默**。注册失败（权限、策略、非 Windows）不该弹错误——
 *    用户只是想看个笔记，不该被注册表问题拦住。
 * 3. **只做一次**。用 ui 偏好记标记，之后不再重复写注册表。
 * 4. **可撤销**。设置页随时能关，关了就记住，不再自动注册。
 * 5. **便携版不动注册表**（第二轮审计决策 2）。`portable.flag` 的语义是
 *    「解压即用、不碰宿主」，往 `HKCU\Software\Classes` 写东西直接违背它：
 *    用户把文件夹拷到 U 盘换台机器，留下的那批键指向一个不存在的路径，
 *    而且他根本没同意过。所以便携版启动时**跳过自动注册**；
 *    设置页的两个开关仍然可用（那是用户明确点的），只是旁注提醒
 *    「移动目录后要重新开关一次」。
 * 6. **陈旧指向要自愈**（第五轮审计真缺陷）。`fileassoc.autoDone` 只记
 *    「做过」，不记「做给谁」。把应用从 `C:\A` 挪到 `D:\B` 之后，
 *    `AUTO_KEY` 仍是 `true` → 整个钩子直接返回 → 注册表里那条 ProgID
 *    永远指着 `C:\A\md-reader.exe`。双击 `.md` 得到「找不到文件」，
 *    而设置页的状态灯却是亮的（`query()` 的 `prog_exe_ok` 明明已经
 *    发现路径不对，可惜没人去重写）。所以判断顺序必须反过来：
 *    **先看「当前是不是真的注册给这个 exe」，再决定要不要写**。
 *    `registered` 为假就重写一次，这既修陈旧路径、又不产生多余写入
 *    （`register()` 是幂等的，值相同就是覆盖写）。
 */

import { backend, type FileAssocStatus } from '@/backend';

/** 「已经自动注册过」的标记 */
const AUTO_KEY = 'fileassoc.autoDone';
/** 「用户主动关掉了」的标记——关掉后不再自动注册 */
const OFF_KEY = 'fileassoc.userDisabled';

/**
 * 启动时调一次。异步、不阻塞、不抛错。
 */
export async function maybeRegisterFileAssoc(): Promise<void> {
  try {
    // 用户明确关掉过就别再自作主张
    if (await backend.uiGet(OFF_KEY)) return;

    // 便携版：默认不写注册表（见文件头第 5 条）。
    // 注意这里**不**写 AUTO_KEY —— 用户日后把同一份便携目录换成安装版时，
    // 那次首启仍然应该自动注册。用一次性的返回值跳过即可。
    const info = await backend.appInfo();
    if (info.portable) return;

    const st = await backend.fileAssocStatus();
    if (!st.supported) return;

    // 已经注册给**这个** exe 就什么都不用做（见文件头第 6 条）。
    // 顺序很关键：早先是先判 AUTO_KEY 再查状态，于是换安装目录后
    // 那条陈旧 ProgID 永远不会被修好。
    if (st.registered) {
      // 上次可能写成功但标记没落盘，补标记即可
      if (!(await backend.uiGet(AUTO_KEY))) await backend.uiSet(AUTO_KEY, true);
      return;
    }

    // 这里既覆盖「从没注册过」，也覆盖「注册过但指向别的 exe」。
    await backend.fileAssocRegister();
    await backend.uiSet(AUTO_KEY, true);
  } catch {
    // 注册失败完全静默：这是锦上添花的功能，不该影响阅读
  }
}

/** 用户主动撤销关联时调用，记下「不要再自动开」 */
export async function disableFileAssoc(): Promise<void> {
  try {
    await backend.uiSet(OFF_KEY, true);
    await backend.fileAssocUnregister();
  } catch {
    /* 静默 */
  }
}

/** 用户重新开启时调用，清掉关闭标记 */
export async function enableFileAssoc(): Promise<void> {
  try {
    await backend.uiSet(OFF_KEY, false);
    await backend.fileAssocRegister();
  } catch {
    /* 静默 */
  }
}

/**
 * 把某个扩展名真正设成「双击就用本应用打开」（`R6-5`）。
 *
 * 与 `enableFileAssoc()` 的区别：后者只把本应用放进「打开方式」列表，
 * 不碰 `.md` 的默认值；这个函数会写 `HKCU\Software\Classes\.md` 的默认值
 * 指向 `MDReader.md`，也就是用户双击时**真的**会打开本应用。
 *
 * 三件事的顺序是有讲究的：
 *   1. 先 `uiSet(OFF_KEY, false)` —— 用户点开这个开关就是在表达「我要」，
 *      之前若关过，必须立刻清掉，否则下次启动的自动钩子还会躲着走。
 *   2. 再 `fileAssocSetDefault(ext)` —— 写注册表。
 *   3. 最后 `uiSet(AUTO_KEY, true)` —— 记下「已经自动做过」。这一步放在
 *      写注册表之后，是因为注册失败时不该留下「做过了」的假标记
 *      （第五轮 D-05 的教训：标记只记「做过」不记「做给谁」，
 *      换目录后就成了永不修复的陈旧指向）。
 *
 * **不能保证生效的情形**：Windows 10/11 的 `UserChoice` 优先级高于
 * `HKCU\Software\Classes`。若用户此前在系统界面里给 `.md` 绑定过别的
 * 默认程序，系统会保留那个选择 —— 本函数返回的 `isDefault` 仍是 `false`，
 * 设置页据此显示「当前由其它程序打开」。这不是 bug，是 Windows 的设计，
 * 只能在提示里告诉用户手动改。
 */
export async function setDefaultFileAssoc(ext: string): Promise<FileAssocStatus> {
  await backend.uiSet(OFF_KEY, false);
  const st = await backend.fileAssocSetDefault(ext);
  await backend.uiSet(AUTO_KEY, true);
  return st;
}
