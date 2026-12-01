import React, { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InvoiceDetailDialog } from "../src/components/InvoiceDetailDialog";
import { TAX_PRECISION_ERROR, TAX_RANGE_ERROR } from "../src/lib/bulk-edit-validation";
import type { Invoice } from "@workspace/api-client-react";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  pdfText: "",
}));
// The PDF mock loads instantly and renders the selectable text layer as plain text;
// no real invoice PDF or database row is involved.
vi.mock("react-pdf", () => ({
  Document: ({ children, onLoadSuccess }: { children?: React.ReactNode; onLoadSuccess?: (d: { numPages: number }) => void }) => {
    // Asynchronous like the real loader, so the viewer's own reset effect runs first.
    useEffect(() => {
      const timer = setTimeout(() => onLoadSuccess?.({ numPages: 1 }), 0);
      return () => clearTimeout(timer);
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="pdf-document">{children}</div>;
  },
  Page: () => <span data-testid="pdf-text">{mocks.pdfText}</span>,
  pdfjs: { GlobalWorkerOptions: {} },
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@workspace/api-client-react", () => ({
  useListLieferanten: () => ({ data: [] }),
  useUpdateInvoice: () => ({ mutateAsync: mocks.save }),
  getListInvoicesQueryKey: () => ["invoices"],
  getGetInvoiceStatsQueryKey: () => ["stats"],
}));
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.pdfText = ""; });

it("validates detail tax before calculation, retains rejected rates and saves zero as zero", async () => {
  mocks.save.mockRejectedValueOnce({ status: 400 }).mockResolvedValue({});
  const invoice = { id: 1, steuersatz: 19, bruttoBetrag: 119 } as Invoice;
  render(<QueryClientProvider client={new QueryClient()}><InvoiceDetailDialog open invoice={invoice} onOpenChange={vi.fn()} /></QueryClientProvider>);
  const input = screen.getByRole("textbox", { name: "MwSt %" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "101" } });
  fireEvent.blur(input);
  expect(mocks.save).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("0 und 100");
  fireEvent.change(input, { target: { value: "7,55" } });
  fireEvent.blur(input);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Nicht gespeichert"));
  expect(input.value).toBe("7,55");
  fireEvent.change(input, { target: { value: "0" } });
  fireEvent.blur(input);
  await waitFor(() => expect(mocks.save).toHaveBeenLastCalledWith({ id: 1, data: { steuersatz: 0, nettoBetrag: 119, steuerBetrag: 0 } }));
  expect(screen.queryByRole("alert")).toBeNull();
});

describe("tax rate captured from a PDF selection", () => {
  // Fictitious PDF invoice: only the Dropbox link matters so the PDF viewer is shown.
  const pdfInvoice = { id: 42, herkunft: "pdf", dropboxFileId: "id:test-only", steuersatz: 19, bruttoBetrag: 119 } as Invoice;

  async function captureTaxFromPdf(selected: string) {
    mocks.pdfText = `MwSt ${selected} %`;
    render(<QueryClientProvider client={new QueryClient()}><InvoiceDetailDialog open invoice={pdfInvoice} onOpenChange={vi.fn()} /></QueryClientProvider>);
    const input = screen.getByRole("textbox", { name: "MwSt %" }) as HTMLInputElement;
    const captureButton = input.parentElement!.parentElement!.querySelector<HTMLButtonElement>('button[title="Text aus PDF übernehmen"]')!;
    fireEvent.click(captureButton);
    expect(screen.getByText("MwSt %", { selector: "strong" })).toBeTruthy();
    const pdfText = await screen.findByTestId("pdf-text");
    vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => ` ${selected} ` } as Selection);
    fireEvent.mouseUp(pdfText);
    // Capture mode ends once the marking has been processed, regardless of outcome.
    await waitFor(() => expect(screen.queryByText("MwSt %", { selector: "strong" })).toBeNull());
    return input;
  }

  it.each([
    ["101", TAX_RANGE_ERROR],
    ["7,555", TAX_PRECISION_ERROR],
  ])("keeps invalid marking %s as a correctable draft without saving", async (selected, message) => {
    const input = await captureTaxFromPdf(selected);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(input.value).toBe(selected);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    // The retained draft can be corrected in place and then saves normally.
    mocks.save.mockResolvedValue({});
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ id: 42, data: { steuersatz: 7, nettoBetrag: 111.21, steuerBetrag: 7.79 } }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["0", { steuersatz: 0, nettoBetrag: 119, steuerBetrag: 0 }],
    ["7,5", { steuersatz: 7.5, nettoBetrag: 110.7, steuerBetrag: 8.3 }],
  ])("saves valid marking %s with recalculated net and tax", async (selected, data) => {
    mocks.save.mockResolvedValue({});
    const input = await captureTaxFromPdf(selected);
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(`"${selected}" → MwSt %`));
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith({ id: 42, data });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.value).toBe(selected);
    expect(input.getAttribute("aria-invalid")).toBe("false");
  });
});
