const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { after, before, describe, test } = require("node:test");
const mongoose = require("mongoose");
const WebSocket = require("ws");

const MONGODB_URI = process.env.TEST_MONGODB_URI;
const ESP_SHARED_SECRET = "test-only-device-secret";
const DAY_MS = 24 * 60 * 60 * 1000;
const PASSWORD = "test-password";

const getAvailablePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

describe("hotel flows", { skip: MONGODB_URI ? false : "TEST_MONGODB_URI is not set" }, () => {
  const sockets = [];
  let baseUrl;
  let child;
  let db;
  let output = "";
  let quarto;
  let servicos;

  const request = async (method, route, { body, token, headers } = {}) => {
    const response = await fetch(baseUrl + route, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const connect = () =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(baseUrl.replace("http", "ws"));
      sockets.push(socket);
      socket.once("error", reject);
      socket.once("message", (data) => resolve({ socket, id: JSON.parse(data).loginId }));
    });

  const nextMessage = (socket) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No WebSocket message")), 5000);
      socket.once("message", (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(data));
      });
    });

  const login = async (email) => {
    const { socket, id } = await connect();
    const { status, body } = await request("POST", "/api/login", {
      body: { email, senha: PASSWORD, id },
    });
    assert.equal(status, 200);
    return { socket, id, token: body.token, user: body.funcionario || body.hospede };
  };

  before(async () => {
    await mongoose.connect(MONGODB_URI);
    await mongoose.connection.dropDatabase();
    db = require("../models");
    const { hashPassword } = require("../scripts/security");
    const senha = await hashPassword(PASSWORD);

    for (const nome of ["segurança", "limpeza", "cozinha"]) {
      const cargo = await db.Cargo.create({ nome, salarioBase: 1000 });
      await db.Funcionario.create({
        nome,
        cpf: nome,
        email: `${nome}@example.com`,
        nascimento: "1990-01-01",
        senha,
        cargo,
      });
    }
    await db.Hospede.create({
      nome: "Guest",
      cpf: "123",
      email: "guest@example.com",
      nascimento: "1990-01-01",
      senha,
    });
    quarto = await db.Quarto.create({
      nome: "Room",
      numero: "1",
      macAddressEsp: "AA:BB",
      maxOcupantes: 2,
      precoBase: 100,
      imageUrl: "room.jpg",
    });
    servicos = await db.Servico.create([
      { nome: "Room service", tipo: "Serviço de quarto" },
      { nome: "Pizza", tipo: "Jantar" },
    ]);

    const port = await getAvailablePort();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.js"], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env,
        PORT: String(port),
        MONGODB_URI,
        AUTH_TOKEN_SECRET: "test-only-secret-with-enough-length",
        AUTH_TOKEN_TTL_MS: "60000",
        ESP_SHARED_SECRET,
        ALLOW_DESTRUCTIVE_STARTUP_TASKS: "false",
        ALLOWED_WS_ORIGINS: "",
      },
    });
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ready = await fetch(`${baseUrl}/health/readiness`).catch(() => null);
      if (ready?.status === 200) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Server did not become ready:\n${output}`);
  });

  after(async () => {
    sockets.forEach((socket) => socket.terminate());
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    await mongoose.disconnect();
  });

  test("rejects a wrong password", async () => {
    const { status, body } = await request("POST", "/api/login", {
      body: { email: "guest@example.com", senha: "wrong", id: "1" },
    });
    assert.equal(status, 404);
    assert.equal(body.error, "Pessoa não encontrada, confira as credenciais");
  });

  test("login never returns the password hash", async () => {
    const { user } = await login("guest@example.com");
    assert.equal(user.nome, "Guest");
    assert.equal("senha" in user, false);
  });

  test("security staff book a room, assign services, and receive guest reports", async () => {
    const security = await login("segurança@example.com");
    const guest = await login("guest@example.com");
    const booking = {
      titular: guest.user._id,
      quarto: String(quarto._id),
      checkIn: new Date(Date.now() - DAY_MS).toISOString(),
      checkOut: new Date(Date.now() + DAY_MS).toISOString(),
    };

    const reserva = await request("POST", "/api/reserva", { body: booking, token: security.token });
    assert.equal(reserva.status, 200);
    assert.equal(reserva.body.quarto.nome, "Room");
    assert.equal(reserva.body.hospedes[0].hospede.nome, "Guest");

    const conflict = await request("POST", "/api/reserva", { body: booking, token: security.token });
    assert.equal(conflict.status, 406);

    const listed = await request("GET", "/api/hospedes", { token: security.token });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);

    for (const [index, nome] of ["limpeza", "cozinha"].entries()) {
      const servico = await request("POST", "/api/servico", {
        body: { idReserva: reserva.body._id, idServico: String(servicos[index]._id) },
        token: guest.token,
      });
      assert.equal(servico.status, 200);
      const assigned = await db.Funcionario.findById(
        servico.body.funcionario._id || servico.body.funcionario
      );
      assert.equal(assigned.nome, nome);

      const statusMessage = nextMessage(guest.socket);
      const updated = await request("POST", "/api/statusservico", {
        body: { id: servico.body._id, status: "pronto" },
        token: security.token,
      });
      assert.equal(updated.body.status, "pronto");
      assert.equal((await statusMessage).status, "pronto");
    }

    const reportMessage = nextMessage(security.socket);
    const report = await request("POST", "/api/report", {
      body: { id: guest.user._id, text: "Noise next door" },
      token: guest.token,
    });
    assert.equal(report.status, 200);
    assert.equal((await reportMessage).texto, "Noise next door");

    const card = await db.CartaoChave.create({ codigo: "CARD-1" });
    await db.Reserva.updateOne({ _id: reserva.body._id }, { $push: { cartoesChave: card } });
    const doorMessage = nextMessage(guest.socket);
    const door = await request("POST", "/api/auth", {
      body: { mac: "AA:BB", cartao: "CARD-1" },
      headers: { "x-esp-secret": ESP_SHARED_SECRET },
    });
    assert.equal(door.status, 200);
    assert.equal(door.body.reserva._id, reserva.body._id);
    assert.ok((await doorMessage).cartao);

    const finished = await request("POST", "/api/updatereserva", {
      body: { id: reserva.body._id, update: "finalizada" },
      token: security.token,
    });
    assert.equal(finished.body.status, "FINALIZADA");
  });

  test("the garage logs a registered car and notifies its owner", async () => {
    const security = await login("segurança@example.com");
    const guest = await login("guest@example.com");
    const carro = await request("POST", "/api/carro", {
      body: { cor: "preto", modelo: "fusca", placa: "ABC1D23" },
      token: security.token,
    });
    assert.equal(carro.status, 200);
    await db.Hospede.updateOne({ _id: guest.user._id }, { $push: { carros: carro.body._id } });

    const garageMessage = nextMessage(guest.socket);
    const log = await request("POST", "/api/garagem", {
      body: { placa: "ABC1D23", status: "entrada" },
      token: security.token,
    });
    assert.equal(log.status, 200);
    assert.equal((await garageMessage).status, "entrada");
  });

  test("closing a socket removes its connection from the user", async () => {
    const guest = await login("guest@example.com");
    const isStored = async () =>
      (await db.Hospede.findById(guest.user._id)).conexoes.includes(guest.id);
    assert.equal(await isStored(), true);

    guest.socket.close();
    for (let attempt = 0; attempt < 50 && (await isStored()); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(await isStored(), false);
  });

  test("the seed script can drop and recreate all data", async () => {
    await require("../scripts/testDatabase").run();
    assert.equal(await db.Quarto.countDocuments(), 3);
    assert.equal(await db.Hospede.countDocuments(), 4);
  });
});
