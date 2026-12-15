import { describe, expect, it } from "vitest";
import { AnimationHistory } from "./history.js";

describe("共用编辑历史", () => {
  it("支持 Effect 源码快照、撤销分支和无变化提交", () => {
    const history = new AnimationHistory({ source: "[effect_a]\nlife:60\n", selected: "a" }, 2);
    history.commit({ source: "[effect_b]\nlife:60\n", selected: "b" });
    const previous = history.undo();
    expect(previous.selected).toBe("a");
    history.commit(previous);
    expect(history.canRedo).toBe(true);
    expect(history.redo().selected).toBe("b");
    history.undo();
    history.commit({ source: "[effect_c]\nlife:60\n", selected: "c" });
    expect(history.canRedo).toBe(false);
    expect(history.current.selected).toBe("c");
  });

  it("不会被调用方修改快照，且历史数量始终有界", () => {
    const initial = { source: "0" };
    const history = new AnimationHistory(initial, 2);
    initial.source = "unexpected";
    expect(history.current.source).toBe("0");
    history.current.source = "unexpected";
    for (const source of ["1", "2", "3"]) history.commit({ source });
    expect(history.undo().source).toBe("2");
    expect(history.undo().source).toBe("1");
    expect(history.canUndo).toBe(false);
    expect(history.undo().source).toBe("1");
  });
});
