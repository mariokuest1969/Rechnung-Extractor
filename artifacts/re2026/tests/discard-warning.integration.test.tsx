import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InvoiceDetailDialog } from "../src/components/InvoiceDetailDialog";
import { BuchungsDialog } from "../src/components/BuchungsDialog";
import type { Invoice } from "@workspace/api-client-react";

const mocks = vi.hoisted(() => ({ save: vi.fn(), bulk: vi.fn(), single: vi.fn(), accounts: [] as never[], pending: false }));
vi.mock("react-pdf", () => ({
  Document: () => null, Page: () => null, pdfjs: { GlobalWorkerOptions: {} },
}));
vi.mock("@workspace/api-client-react", () => ({
  useListLieferanten: () => ({ data: [] }),
  useListBuchungskonten: () => ({ data: mocks.accounts }),
  useCreateBuchungskonto: () => ({ mutate: vi.fn() }),
  useDeleteBuchungskonto: () => ({ mutate: vi.fn() }),
  useBulkUpdateInvoices: () => ({ mutate: mocks.bulk }),
  useUpdateInvoice: ({ mutation }: any) => ({
    mutateAsync: mocks.save,
    isPending: mocks.pending,
    mutate: (payload: unknown) => { mocks.single(payload); mutation.onSuccess(); },
  }),
  getListInvoicesQueryKey: () => ["invoices"],
  getGetInvoiceStatsQueryKey: () => ["stats"],
  getListBuchungskontenQueryKey: () => ["accounts"],
}));
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.pending = false; });

const wrap = (node: React.ReactNode) => <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>;
const warning = () => screen.queryByText("Ungespeicherte Änderungen verwerfen?");

it("closes the detail view without a warning when nothing changed or changes were saved", async () => {
  mocks.save.mockResolvedValue({});
  const close = vi.fn();
  const invoice = { id: 1, herkunft: "manual", bemerkung: "alt" } as Invoice;
  render(wrap(<InvoiceDetailDialog open invoice={invoice} onOpenChange={close} />));
  fireEvent.click(screen.getByTitle("Schließen"));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(warning()).toBeNull();

  close.mockClear();
  const note = screen.getByRole("textbox", { name: "Bemerkung" });
  fireEvent.change(note, { target: { value: "neu" } });
  fireEvent.blur(note);
  await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ id: 1, data: { bemerkung: "neu" } }));
  fireEvent.click(screen.getByTitle("Schließen"));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(warning()).toBeNull();
});

it("warns before discarding a rejected detail amount and allows continuing or discarding", async () => {
  const close = vi.fn();
  const invoice = { id: 2, herkunft: "manual", bruttoBetrag: 10 } as Invoice;
  render(wrap(<InvoiceDetailDialog open invoice={invoice} onOpenChange={close} />));
  const brutto = screen.getByRole("textbox", { name: "Brutto" }) as HTMLInputElement;
  fireEvent.change(brutto, { target: { value: "1,234" } });
  brutto.focus();
  // Closing commits the focused field; the rejected amount must trigger the warning.
  fireEvent.click(screen.getByTitle("Schließen"));
  await waitFor(() => expect(warning()).not.toBeNull());
  expect(mocks.save).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText("Weiterbearbeiten"));
  await waitFor(() => expect(warning()).toBeNull());
  expect(close).not.toHaveBeenCalled();
  expect(brutto.value).toBe("1,234");

  fireEvent.click(screen.getByTitle("Schließen"));
  await waitFor(() => expect(warning()).not.toBeNull());
  fireEvent.click(screen.getByText("Änderungen verwerfen"));
  expect(close).toHaveBeenCalledWith(false);
});

it("warns when a rejected tax rate would be lost via Escape", async () => {
  const close = vi.fn();
  const invoice = { id: 3, herkunft: "manual", steuersatz: 19, bruttoBetrag: 119 } as Invoice;
  render(wrap(<InvoiceDetailDialog open invoice={invoice} onOpenChange={close} />));
  const rate = screen.getByRole("textbox", { name: "MwSt %" });
  fireEvent.change(rate, { target: { value: "101" } });
  fireEvent.blur(rate);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(warning()).not.toBeNull());
  expect(close).not.toHaveBeenCalled();
});

it("guards unsaved single bookings but not unchanged ones, saved ones or bulk bookings", async () => {
  const close = vi.fn();
  const invoice = { id: 4, buchungskonto1: "4400", buchungskonto1Betrag: 10, buchungstext: "x" } as Invoice;
  const { unmount } = render(wrap(<BuchungsDialog open onOpenChange={close} invoiceIds={[4]} singleInvoice={invoice} />));
  fireEvent.click(screen.getByText("Abbrechen"));
  expect(close).toHaveBeenCalledWith(false);
  expect(warning()).toBeNull();

  close.mockClear();
  fireEvent.change(screen.getByLabelText("Buchungskonto 1 Betrag"), { target: { value: "1,234" } });
  fireEvent.click(screen.getByText("Buchung speichern"));
  expect(mocks.single).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Abbrechen"));
  await waitFor(() => expect(warning()).not.toBeNull());
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Weiterbearbeiten"));
  await waitFor(() => expect(warning()).toBeNull());
  expect((screen.getByLabelText("Buchungskonto 1 Betrag") as HTMLInputElement).value).toBe("1,234");

  fireEvent.change(screen.getByLabelText("Buchungskonto 1 Betrag"), { target: { value: "12" } });
  fireEvent.click(screen.getByText("Abbrechen"));
  await waitFor(() => expect(warning()).not.toBeNull());
  fireEvent.click(screen.getByText("Änderungen verwerfen"));
  expect(close).toHaveBeenCalledWith(false);

  close.mockClear();
  fireEvent.click(screen.getByText("Buchung speichern"));
  expect(mocks.single).toHaveBeenCalled();
  expect(close).toHaveBeenCalledWith(false);
  expect(warning()).toBeNull();
  unmount();

  const bulkClose = vi.fn();
  render(wrap(<BuchungsDialog open onOpenChange={bulkClose} invoiceIds={[4, 5]} singleInvoice={null} />));
  fireEvent.change(screen.getByLabelText("Buchungskonto 1 Betrag"), { target: { value: "5" } });
  fireEvent.click(screen.getByText("Abbrechen"));
  expect(bulkClose).toHaveBeenCalledWith(false);
  expect(warning()).toBeNull();
});

it("keeps warning for a newer rejected draft when an earlier save finishes later", async () => {
  let finishFirstSave!: (value: unknown) => void;
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => { finishFirstSave = resolve; }));
  const close = vi.fn();
  const invoice = { id: 5, herkunft: "manual", bruttoBetrag: 10 } as Invoice;
  render(wrap(<InvoiceDetailDialog open invoice={invoice} onOpenChange={close} />));
  const brutto = screen.getByRole("textbox", { name: "Brutto" }) as HTMLInputElement;
  fireEvent.blur(brutto);
  expect(mocks.save).toHaveBeenCalledTimes(1);
  fireEvent.change(brutto, { target: { value: "1,234" } });
  brutto.focus();
  fireEvent.click(screen.getByTitle("Schließen"));
  finishFirstSave({});
  await waitFor(() => expect(warning()).not.toBeNull());
  expect(close).not.toHaveBeenCalled();
  expect(brutto.value).toBe("1,234");
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("keeps a newer rejected draft when the refetch after an earlier save updates the invoice", async () => {
  let finishFirstSave!: (value: unknown) => void;
  mocks.save.mockImplementationOnce(() => new Promise((resolve) => { finishFirstSave = resolve; }));
  const close = vi.fn();
  const invoice = { id: 6, herkunft: "manual", bemerkung: "alt" } as Invoice;
  const client = new QueryClient();
  const view = (data: Invoice) => <QueryClientProvider client={client}><InvoiceDetailDialog open invoice={data} onOpenChange={close} /></QueryClientProvider>;
  const { rerender } = render(view(invoice));
  const note = screen.getByRole("textbox", { name: "Bemerkung" }) as HTMLInputElement;
  fireEvent.change(note, { target: { value: "erste" } });
  fireEvent.blur(note);
  fireEvent.change(note, { target: { value: "zweite" } });
  finishFirstSave({});
  rerender(view({ ...invoice, bemerkung: "erste" }));
  await waitFor(() => expect(note.value).toBe("zweite"));
  note.focus();
  fireEvent.click(screen.getByTitle("Schließen"));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
  expect(mocks.save).toHaveBeenLastCalledWith({ id: 6, data: { bemerkung: "zweite" } });
});

it("locks single booking inputs while a save is running", () => {
  mocks.pending = true;
  const invoice = { id: 7, buchungskonto1Betrag: 10 } as Invoice;
  render(wrap(<BuchungsDialog open onOpenChange={vi.fn()} invoiceIds={[7]} singleInvoice={invoice} />));
  expect(screen.getByLabelText("Buchungskonto 1 Betrag").matches(":disabled")).toBe(true);
  expect(screen.getByPlaceholderText("Buchungstext / Verwendungszweck").matches(":disabled")).toBe(true);
});
