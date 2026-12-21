/**
 * What a mail relay may make this server hold while it answers.
 *
 * The relay is an address an operator typed, reached over a network, so what it sends is read with
 * a ceiling like everything else that arrives from outside.
 */
import net from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { sendMail, setSmtpConnect, SmtpError } from "../src/collab/smtp.js";

const servers: net.Server[] = [];

afterEach(async () => {
  setSmtpConnect(undefined);
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
});

describe("a mail relay's answer", () => {
  it("is given up on when one answer never ends, long before the wait for it would", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      socket.write("220 relay ready\r\n");
      socket.once("data", () => {
        // An answer to the greeting made of continuation lines and no last one, a little at a
        // time: each piece is far under what the reader holds at once, so only a count of the
        // whole answer can notice.
        const piece = `250-${"x".repeat(60)}\r\n`.repeat(16);
        const more = (): void => {
          if (socket.destroyed) return;
          socket.write(piece, () => setTimeout(more, 1));
        };
        more();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const closing = server.close.bind(server);
    server.close = ((callback?: (error?: Error) => void) => {
      for (const socket of sockets) socket.destroy();
      return closing(callback);
    }) as net.Server["close"];
    const port = (server.address() as net.AddressInfo).port;
    setSmtpConnect(() => net.connect({ host: "127.0.0.1", port }));

    const sent = sendMail(
      { host: "relay.invalid", port: 25, secure: false, from: "team@example.com" },
      { to: "bob@example.com", subject: "hi", text: "hello" },
    );
    await expect(sent).rejects.toThrow(SmtpError);
    await expect(sent).rejects.toThrow(/too much/);
  }, 4000);
});
