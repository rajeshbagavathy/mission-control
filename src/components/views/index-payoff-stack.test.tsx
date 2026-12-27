import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { IndexPayoffStack } from "@/components/views/index-payoff-stack";

afterEach(() => cleanup());

describe("IndexPayoffStack", () => {
  it("shows every live index at once and does not hide them behind tabs", () => {
    render(
      <IndexPayoffStack
        groups={[
          { ticker: "NIFTY", aliases: ["Muthu"] },
          { ticker: "BANKNIFTY", aliases: ["Saranya", "Indra"] },
        ]}
        renderGroup={(group) => <div>{group.ticker} payoff for {group.aliases.join(", ")}</div>}
      />,
    );

    expect(screen.getByText("NIFTY payoff for Muthu")).toBeTruthy();
    expect(screen.getByText("BANKNIFTY payoff for Saranya, Indra")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("stacks Monday's three live indexes on Summary without tabs", () => {
    render(
      <IndexPayoffStack
        groups={[
          { ticker: "NIFTY", aliases: ["Muthu-5paisa-xts"] },
          { ticker: "BANKNIFTY", aliases: ["Saranya - firststock"] },
          { ticker: "MIDCPNIFTY", aliases: ["Indra - firststock"] },
        ]}
        renderGroup={(group) => (
          <div>
            Payoff · {group.ticker} {group.aliases.join(", ")}
          </div>
        )}
      />,
    );

    expect(screen.getByLabelText("NIFTY payoff")).toBeTruthy();
    expect(screen.getByLabelText("BANKNIFTY payoff")).toBeTruthy();
    expect(screen.getByLabelText("MIDCPNIFTY payoff")).toBeTruthy();
    expect(screen.getByText("Payoff · NIFTY Muthu-5paisa-xts")).toBeTruthy();
    expect(screen.getByText("Payoff · BANKNIFTY Saranya - firststock")).toBeTruthy();
    expect(screen.getByText("Payoff · MIDCPNIFTY Indra - firststock")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("shows an empty note when no index book is known yet", () => {
    render(<IndexPayoffStack groups={[]} renderGroup={() => null} />);
    expect(screen.getByText(/no index book/i)).toBeTruthy();
  });
});
