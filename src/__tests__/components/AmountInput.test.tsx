// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AmountInput } from "@/components/AmountInput";

const EXACT = "773.207913956710379499";
const field = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;

describe("AmountInput", () => {
  afterEach(cleanup);

  it("shortens a long amount until focused, without changing the stored amount", () => {
    const onChange = vi.fn();
    render(<AmountInput value={EXACT} onChange={onChange} />);

    expect(field().value).toBe("773.2079");
    expect(field().title).toBe(EXACT);

    fireEvent.focus(field());
    expect(field().value).toBe(EXACT);

    fireEvent.blur(field());
    expect(field().value).toBe("773.2079");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["", "1", "1.", "0.1", "12.3456"])("leaves %j as typed", (value) => {
    render(<AmountInput value={value} onChange={() => {}} />);
    expect(field().value).toBe(value);
    expect(field().title).toBe("");
  });

  it("keeps significant digits of small amounts", () => {
    render(<AmountInput value="0.000005314159" onChange={() => {}} />);
    expect(field().value).toBe("0.000005314");
  });

  it("does not shorten while typing", () => {
    function Harness() {
      const [value, setValue] = useState("");
      return <AmountInput value={value} onChange={setValue} />;
    }
    render(<Harness />);
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: "1.234567" } });
    expect(field().value).toBe("1.234567");
  });
});
