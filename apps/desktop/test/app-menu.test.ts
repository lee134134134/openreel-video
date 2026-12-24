import { describe, it, expect } from "vitest";
import { buildMenuTemplate } from "../src/main/app-menu";

describe("buildMenuTemplate", () => {
  it("includes the app menu first on mac and not on others", () => {
    const mac = buildMenuTemplate("darwin");
    expect(mac[0].label).toBe("RunReel Video");
    const win = buildMenuTemplate("win32");
    expect(win[0].label).toBe("文件");
  });
  it("has File/Edit/View/Window/Help groups", () => {
    const labels = buildMenuTemplate("win32").map((m) => m.label);
    for (const l of ["文件", "编辑", "显示", "窗口", "帮助"]) expect(labels).toContain(l);
  });
  it("File>New uses CmdOrCtrl+N", () => {
    const file = buildMenuTemplate("win32").find((m) => m.label === "文件");
    const item = file?.submenu?.find((s) => s.label === "新建项目");
    expect(item?.accelerator).toBe("CmdOrCtrl+N");
  });
  it("exposes settings with the platform shortcut", () => {
    const macApp = buildMenuTemplate("darwin")[0];
    expect(macApp.submenu?.find((item) => item.actionId === "settings")?.accelerator)
      .toBe("Cmd+,");

    const windowsEdit = buildMenuTemplate("win32").find(
      (menu) => menu.label === "编辑",
    );
    expect(
      windowsEdit?.submenu?.find((item) => item.actionId === "settings")
        ?.accelerator,
    ).toBe("Ctrl+,");
  });
});
