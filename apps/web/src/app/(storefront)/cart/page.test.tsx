import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { metadata } from "./page";

vi.mock("../../../components/cart/cart-page-content", () => ({
  CartPageContent: () => <div data-testid="cart-page-content" />,
}));

describe("/cart page route", () => {
  it("exports noindex metadata and the Shopping cart title (AC-4, AC-17)", async () => {
    const { default: CartPage } = await import("./page");

    expect(metadata.title).toBe("Shopping cart");
    expect(metadata.robots).toEqual({
      index: false,
      follow: false,
    });

    render(<CartPage />);
    expect(screen.getByTestId("cart-page-content")).toBeInTheDocument();
  });
});
