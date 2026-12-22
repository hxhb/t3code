import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { DesktopNetworkForm } from "./DesktopNetworkSettings";

const respond = async (name: "Confirm" | "Cancel") => {
  await userEvent.click(page.getByRole("button", { name, exact: true }));
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
};

const state = {
  mode: "network-accessible" as const,
  backendPort: 3773,
  endpointUrl: null,
  advertisedHost: null,
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
};

it("shows the WSL fallback without replacing the requested port", async () => {
  await using _dialogs = await render(<ConfirmDialogHost />);
  const save = vi.fn().mockResolvedValue("wsl-unavailable");
  await using screen = await render(
    <DesktopNetworkForm
      state={{ ...state, portFallback: "wsl", savedBackendPort: 4000 }}
      allowLan
      onSave={save}
    />,
  );
  await expect
    .element(screen.getByRole("textbox", { name: "Server listening port" }))
    .toHaveValue("4000");
  expect(screen.container.textContent).toContain("unavailable in WSL");
  expect(screen.container.textContent).toContain("3773");
  await userEvent.click(screen.getByRole("button", { name: "Save and restart" }));
  await respond("Confirm");
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.container.textContent).toContain("WSL cannot bind this port");
});

it("edits both fields with one confirmation and keeps drafts when the port is busy", async () => {
  const save = vi.fn().mockResolvedValueOnce("unavailable").mockResolvedValue("saved");
  await using _dialogs = await render(<ConfirmDialogHost />);
  await using screen = await render(<DesktopNetworkForm state={state} allowLan onSave={save} />);
  const port = screen.getByRole("textbox", { name: "Server listening port" });
  const cidrs = screen.getByRole("textbox", { name: "Additional LAN networks" });
  const submit = screen.getByRole("button", { name: "Save and restart" });
  await port.fill("17773");
  await cidrs.fill("203.0.113.7/24");
  await expect.element(submit).toBeDisabled();
  await cidrs.fill("203.0.113.0/24, 198.51.100.0/24");
  await port.fill("65536");
  await expect.element(submit).toBeDisabled();
  await port.fill("17773");
  await userEvent.click(submit);
  await respond("Cancel");
  expect(save).not.toHaveBeenCalled();
  await userEvent.click(submit);
  await respond("Confirm");
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(save).toHaveBeenCalledExactlyOnceWith({
    previous: { port: null, cidrs: "" },
    next: { port: 17773, cidrs: "203.0.113.0/24,198.51.100.0/24" },
  });
  await userEvent.click(screen.getByRole("button", { name: "Restore default" }));
  await userEvent.click(submit);
  await respond("Confirm");
  expect(save).toHaveBeenLastCalledWith({
    previous: { port: null, cidrs: "" },
    next: { port: null, cidrs: "203.0.113.0/24,198.51.100.0/24" },
  });
});

it("keeps the saved port when editing networks under a port override", async () => {
  const save = vi.fn().mockResolvedValue("saved");
  await using _dialogs = await render(<ConfirmDialogHost />);
  await using screen = await render(
    <DesktopNetworkForm
      state={{ ...state, backendPortFromEnv: true, savedBackendPort: 15555 }}
      allowLan
      onSave={save}
    />,
  );
  await expect
    .element(screen.getByRole("textbox", { name: "Server listening port" }))
    .toBeDisabled();
  await screen.getByRole("textbox", { name: "Additional LAN networks" }).fill("203.0.113.0/24");
  await userEvent.click(screen.getByRole("button", { name: "Save and restart" }));
  await respond("Confirm");
  expect(save).toHaveBeenCalledExactlyOnceWith({
    previous: { port: 15555, cidrs: "" },
    next: { port: 15555, cidrs: "203.0.113.0/24" },
  });
});
