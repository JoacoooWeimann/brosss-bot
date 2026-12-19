// =============================================================
//  BROSSS BOT
//  Una vuelta completa (corre cada 15 min):
//   1. Lee #vincular y arma la lista de jugadores.
//   2. Busca a cada uno en Steam y Leetify.
//   3. Le reacciona ✅ o ❌ (y le explica qué falta, una sola vez).
//   4. Edita el mensaje del ranking en #ranking (o lo crea).
//   5. Lo opcional, cada parte por su lado (si una falla, sigue):
//      #historial, #clips, #bumpeador, #memes, #streams y #redes.
//   6. Guarda los clips de TikTok para la página web (datos/clips.json).
// =============================================================

import { fileURLToPath } from "node:url";
import { idDeCanal } from "./ids.js";
import { crearCliente } from "./discord.js";
import { resolverSteamId } from "./steam.js";
import { consultarLeetify } from "./leetify.js";
import { registrosDesdeMensajes, OK, ERROR, MOTIVOS } from "./vincular.js";
import { armarEmbed, embedConImagen, ordenar } from "./ranking.js";
import { svgRanking, renderizar, huella, cargarAvatares } from "./ranking-imagen.js";
import * as semana from "./semana.js";
import * as datosJugadores from "./jugadores-datos.js";
import * as csnades from "./csnades.js";
import * as logros from "./logros.js";
import { recientes } from "./forma.js";
import {
  consultarPartidas, consultarDetalle, agrupar, embedPartida, embedPartidaConImagen, yaPublicadas, sinImagen, idDeUrl, embedMejorado,
} from "./partidas.js";
import { svgPartida } from "./partida-imagen.js";
import { consultarTiktok, videosNuevos, mensajeVideo } from "./tiktok.js";
import { revisarBump, mensajeBump } from "./bump.js";
import { publicadosAntes, tocaPublicar, buscarMeme, mensajeMeme, SUBREDDITS } from "./memes.js";
import { cargarConfigWeb, juntarStreamers, consultarCanal } from "./kick.js";
import { alertasPrevias, revisarStreams, mensajeEnVivo, embedTerminado } from "./streams.js";
import { embedsRedes, consultarStats, hayCambios, TITULO as TITULO_REDES } from "./redes.js";
import { actualizarClipsWeb } from "./clips-web.js";

const ESPERA_MAXIMA_MS = 8000;
const EN_PARALELO = 2; // de a pocos, para que Leetify no corte

// Consulta Steam y Leetify. Devuelve { estado, perfil?, steamId? }.
// Si una API falla devuelve "reintentar": no es culpa del jugador.
export async function evaluar(registro, { pedir, claveLeetify }) {
  try {
    const steamId = await resolverSteamId(registro.perfil, pedir);
    if (!steamId) return { estado: "steam-no-existe" };
    return { ...(await consultarLeetify(steamId, pedir, claveLeetify)), steamId };
  } catch (error) {
    console.warn(`${registro.nombre}: ${error.message}`);
    return { estado: "reintentar" };
  }
}

// Pone la reacción que corresponde y saca la que sobra
async function marcar(cliente, canal, registro, estado) {
  if (estado === "reintentar") return;
  if (estado === "ok") {
    if (registro.reaccionError) await cliente.sacarReaccion(canal, registro.mensajeId, ERROR);
    if (!registro.reaccionOk) await cliente.reaccionar(canal, registro.mensajeId, OK);
    return;
  }
  if (registro.reaccionOk) await cliente.sacarReaccion(canal, registro.mensajeId, OK);
  // La explicación va solo la primera vez, así no llena el canal
  if (!registro.reaccionError) {
    await cliente.reaccionar(canal, registro.mensajeId, ERROR);
    await cliente.responder(canal, registro.mensajeId, MOTIVOS[estado]);
  }
}

async function enTandas(items, tamaño, fn) {
  const resultados = [];
  for (let i = 0; i < items.length; i += tamaño) {
    resultados.push(...(await Promise.all(items.slice(i, i + tamaño).map(fn))));
  }
  return resultados;
}

// Publica en #historial las partidas nuevas de los registrados.
// Si algo falla, no frena el ranking: se reintenta en la próxima vuelta.
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const PAUSA_LEETIFY_MS = 1500; // entre partida y partida, para que Leetify no corte

// Una partida: la tabla completa en imagen (los 10 jugadores). Si Leetify
// corta por exceso de pedidos, se posterga a la próxima vuelta (devuelve
// false). Si falla por otra cosa, sale el resumen de texto.
async function publicarPartida({ cliente, pedir, canalHistorial, claveLeetify, partida, jugadores, conImagen }) {
  if (conImagen) {
    try {
      const detalle = await consultarDetalle(partida.id, pedir, claveLeetify);
      const archivo = `partida-${partida.id}.png`;
      const png = await renderizar(svgPartida(detalle, jugadores));
      await cliente.enviarConArchivos(
        canalHistorial,
        { embeds: [embedPartidaConImagen(partida, archivo), logros.embedDestacadas(partida)].filter(Boolean), allowed_mentions: { parse: [] } },
        [{ nombre: archivo, datos: png }]
      );
      return true;
    } catch (error) {
      if (error.limite) {
        console.warn(`Historial: partida ${partida.id} postergada (${error.message})`);
        return false;
      }
      console.warn(`Historial: partida ${partida.id} sin imagen (${error.message})`);
    }
  }
  await cliente.enviar(canalHistorial, { embeds: [embedPartida(partida), logros.embedDestacadas(partida)].filter(Boolean), allowed_mentions: { parse: [] } });
  return true;
}

// A los resúmenes de texto que quedaron sin imagen (por ejemplo, porque
// Leetify cortó) les agrega la imagen editando el mismo mensaje. Pocos
// por vuelta, para no volver a saturar a Leetify.
async function mejorarSinImagen({ cliente, pedir, canalHistorial, claveLeetify, jugadores, mensajes, botId, cuantos = 2 }) {
  let mejorados = 0;
  for (const m of sinImagen(mensajes, botId).slice(0, cuantos)) {
    const id = idDeUrl(m.embeds[0].url);
    try {
      await pausa(PAUSA_LEETIFY_MS);
      const detalle = await consultarDetalle(id, pedir, claveLeetify);
      const archivo = `partida-${id}.png`;
      const png = await renderizar(svgPartida(detalle, jugadores));
      await cliente.editarConArchivos(canalHistorial, m.id, { embeds: [embedMejorado(m.embeds[0], archivo)] }, [{ nombre: archivo, datos: png }]);
      mejorados++;
    } catch (error) {
      console.warn(`Historial: no pude agregarle la imagen a la partida ${id} (${error.message})`);
      if (error.limite) break;
    }
  }
  return mejorados;
}

async function publicarPartidas({ cliente, pedir, canalHistorial, claveLeetify, jugadores, botId, ahora, conImagen, ventanaPartidas }) {
  try {
    const mensajes = await cliente.mensajes(canalHistorial, 100);
    const publicadas = yaPublicadas(mensajes, botId);
    // Si falla la lista de un jugador, se saltea solo a ese (la próxima vuelta se reintenta)
    const partidasPorJugador = await enTandas(jugadores, EN_PARALELO, async (jugador) => {
      try {
        return { jugador, partidas: await consultarPartidas(jugador.steamId, pedir, claveLeetify) };
      } catch (error) {
        console.warn(`Historial: sin partidas de ${jugador.nombre} esta vuelta (${error.message})`);
        return { jugador, partidas: [] };
      }
    });
    const nuevas = agrupar(partidasPorJugador, { ahora, publicadas, ventana: ventanaPartidas });
    const publicadasAhora = [];
    for (const [i, p] of nuevas.entries()) {
      if (i) await pausa(PAUSA_LEETIFY_MS);
      const ok = await publicarPartida({ cliente, pedir, canalHistorial, claveLeetify, partida: p, jugadores, conImagen });
      // Leetify cortó: el resto queda para la próxima vuelta (en orden)
      if (!ok) break;
      publicadasAhora.push(p);
    }
    if (conImagen) {
      const mejoradas = await mejorarSinImagen({ cliente, pedir, canalHistorial, claveLeetify, jugadores, mensajes, botId });
      if (mejoradas) console.log(`Historial: ${mejoradas} partidas viejas ahora tienen imagen.`);
    }
    return { publicadas: publicadasAhora, partidasPorJugador };
  } catch (error) {
    console.warn(`Historial: ${error.message}`);
    return { publicadas: [], partidasPorJugador: [] };
  }
}

// Logros nuevos: se anuncian en #historial (hasta 10 por mensaje)
async function anunciarLogros({ cliente, canalHistorial, anunciar }) {
  try {
    for (let i = 0; i < anunciar.length; i += 10) {
      await cliente.enviar(canalHistorial, { embeds: anunciar.slice(i, i + 10).map(logros.embedLogro), allowed_mentions: { parse: [] } });
    }
  } catch (error) {
    console.warn(`Logros: ${error.message}`);
  }
}

// Los últimos videos y los números de la cuenta de TikTok (para #clips
// y #redes). Si falla, null.
async function videosTiktok(usuario, pedir) {
  try {
    return await consultarTiktok(usuario, pedir);
  } catch (error) {
    console.warn(`Clips: ${error.message}`);
    return null;
  }
}

// Publica en #clips los videos nuevos de la cuenta de TikTok.
// Igual que el historial: si falla, el ranking sigue.
async function publicarClips({ cliente, canalClips, usuarioTiktok, videos, botId, ahora }) {
  if (!videos) return 0;
  try {
    const publicados = new Set(
      (await cliente.mensajes(canalClips, 100)).filter((m) => m.author?.id === botId).map((m) => m.content ?? "")
    );
    const nuevos = videosNuevos(videos, { ahora, publicados });
    for (const v of nuevos) await cliente.enviar(canalClips, mensajeVideo(usuarioTiktok, v));
    return nuevos.length;
  } catch (error) {
    console.warn(`Clips: ${error.message}`);
    return 0;
  }
}

// Avisa en #bumpeador cuando ya se puede volver a bumpear en DISBOARD
async function recordarBump({ cliente, canalBump, rolBump, botId, ahora }) {
  try {
    const { recordar, borrar, ultimoBump } = revisarBump(await cliente.mensajes(canalBump, 50), { botId, ahora });
    const hace = ultimoBump ? `hace ${Math.round((ahora - ultimoBump) / 60000)} min` : "no encontrado en los últimos 50 mensajes";
    console.log(`Bump: último ${hace}${recordar ? ", aviso enviado" : ""}.`);
    for (const id of borrar) await cliente.borrar(canalBump, id);
    if (recordar) await cliente.enviar(canalBump, mensajeBump(rolBump));
    return recordar;
  } catch (error) {
    console.warn(`Bump: ${error.message}`);
    return false;
  }
}

// Un meme de Reddit en #memes cada tanto (por defecto, cada 6 horas)
async function publicarMeme({ cliente, pedir, canalMemes, subreddits, memesCada, memesForzar, botId, ahora }) {
  try {
    // 500 mensajes: con memes seguidos, así no repite los de los últimos días
    const { links, ultimo } = publicadosAntes(await cliente.mensajes(canalMemes, 500), botId);
    // Forzado (Run workflow → "publicar memes ahora"): uno de cada comunidad, ya
    if (memesForzar) {
      let publicados = 0;
      for (const sub of subreddits) {
        const meme = await buscarMeme([sub], links, pedir);
        if (!meme) continue;
        await cliente.enviar(canalMemes, mensajeMeme(meme));
        links.add(meme.postLink);
        publicados++;
      }
      return publicados > 0;
    }
    if (!tocaPublicar({ ultimo, ahora, cada: memesCada })) return false;
    const meme = await buscarMeme(subreddits, links, pedir);
    if (!meme) return false;
    await cliente.enviar(canalMemes, mensajeMeme(meme));
    return true;
  } catch (error) {
    console.warn(`Memes: ${error.message}`);
    return false;
  }
}

// Kick: alertas en #streams y la tarjeta de #redes
async function streamsYRedes({ cliente, pedir, canalStreams, canalRedes, rolStream, kickExtra, usuarioTiktok, tiktok, botId, ahora }) {
  let configWeb = {};
  try {
    configWeb = await cargarConfigWeb(pedir);
  } catch (error) {
    console.warn(`Streams: no pude leer la lista de la página (${error.message}), uso solo KICK_EXTRA.`);
  }
  const streamers = juntarStreamers(configWeb.streamers, kickExtra);
  const estados = await enTandas(streamers, EN_PARALELO, async (streamer) => {
    try {
      return { streamer, canal: await consultarCanal(streamer.slug) };
    } catch (error) {
      console.warn(`Streams: ${error.message}`);
      return { streamer, canal: null };
    }
  });

  let alertas = 0;
  if (canalStreams) {
    try {
      const previas = alertasPrevias(await cliente.mensajes(canalStreams, 100), botId);
      const { nuevas, cerrar } = revisarStreams(estados, previas);
      for (const { streamer, canal } of nuevas) await cliente.enviar(canalStreams, mensajeEnVivo(streamer, canal, rolStream));
      for (const a of cerrar) await cliente.editar(canalStreams, a.mensaje.id, { embeds: [embedTerminado(a, ahora)] });
      alertas = nuevas.length;
    } catch (error) {
      console.warn(`Streams: ${error.message}`);
    }
  }

  if (canalRedes) {
    try {
      const embeds = embedsRedes({
        streamers: estados,
        tiktok: { usuario: usuarioTiktok, videos: tiktok?.videos ?? [], perfil: tiktok?.perfil ?? null },
        invitacion: configWeb.codigoInvitacion,
        stats: await consultarStats(configWeb.codigoInvitacion, pedir).catch(() => null),
      });
      const mensajes = await cliente.mensajes(canalRedes, 50);
      const propio = mensajes.find((m) => m.author?.id === botId && m.embeds?.[0]?.title === TITULO_REDES);
      // La tarjeta vieja (de un solo bloque) se reemplaza por la nueva
      for (const viejo of mensajes.filter((m) => m.author?.id === botId && m !== propio)) await cliente.borrar(canalRedes, viejo.id);
      if (!propio) await cliente.enviar(canalRedes, { embeds, allowed_mentions: { parse: [] } });
      else if (hayCambios(propio, embeds)) await cliente.editar(canalRedes, propio.id, { embeds });
    } catch (error) {
      console.warn(`Redes: ${error.message}`);
    }
  }
  return alertas;
}

// El ranking como imagen (podio, chapas de Premier, FACEIT). La imagen se
// sube solo si cambió; si no, se edita el texto ("actualizado hace…").
// Si no se puede dibujar, queda la tabla de texto de siempre.
async function publicarRanking({ cliente, pedir, canalRanking, canalVincular, propio, jugadores, datosSemana, ahora, conImagen, datosViejos }) {
  const textoPlano = {
    embeds: [armarEmbed(jugadores, { canalVincular, ahora, semana: datosSemana })],
    allowed_mentions: { parse: [] },
    attachments: [],
  };
  if (conImagen) {
    try {
      const orden = ordenar(jugadores);
      const avatares = await cargarAvatares(orden, pedir);
      const svg = svgRanking(orden, { semana: datosSemana, avatares, cambios: datosSemana.cambios ?? {} });
      const archivo = `ranking-${huella(svg)}.png`;
      const cuerpo = { embeds: [embedConImagen(archivo, { canalVincular, ahora, datosViejos })], allowed_mentions: { parse: [] } };
      const yaEsta = propio?.attachments?.some((a) => a.filename === archivo);
      if (propio && yaEsta) return await cliente.editar(canalRanking, propio.id, cuerpo);
      const adjunto = [{ nombre: archivo, datos: await renderizar(svg) }];
      if (propio) return await cliente.editarConArchivos(canalRanking, propio.id, cuerpo, adjunto);
      return await cliente.enviarConArchivos(canalRanking, cuerpo, adjunto);
    } catch (error) {
      console.warn(`Ranking en imagen: ${error.message}. Queda la tabla de texto.`);
    }
  }
  if (propio) await cliente.editar(canalRanking, propio.id, textoPlano);
  else await cliente.enviar(canalRanking, textoPlano);
}

export async function ejecutar({
  cliente, pedir, canalVincular, canalRanking, canalHistorial, canalClips, usuarioTiktok = "brosss.clips", canalBump, rolBump, canalMemes, subreddits = SUBREDDITS, memesCada, memesForzar = false,
  canalStreams, canalRedes, rolStream, kickExtra = "",
  claveLeetify, historial = null, ahora = Date.now(), conImagen = false, registroLogrosPrevio = null, datosPrevios = null, ventanaPartidas,
}) {
  const registros = registrosDesdeMensajes(await cliente.mensajes(canalVincular));
  const resultados = await enTandas(registros, EN_PARALELO, (r) => evaluar(r, { pedir, claveLeetify }));

  const jugadores = [];
  // Si Leetify falló para alguien, en el ranking quedan sus últimos datos
  const guardados = [];
  for (const [i, registro] of registros.entries()) {
    const { estado, perfil, steamId } = resultados[i];
    await marcar(cliente, canalVincular, registro, estado);
    // En el ranking se ve el nombre de Discord, no el de Steam
    if (estado === "ok")
      jugadores.push({ ...perfil, nombre: registro.nombre, steamId, usuarioId: registro.usuarioId, avatar: registro.avatar });
    else if (estado === "reintentar" && datosPrevios?.jugadores?.[registro.usuarioId])
      guardados.push(datosJugadores.comoJugador(registro.usuarioId, datosPrevios.jugadores[registro.usuarioId]));
  }
  const sinLeetify = registros.length > 0 && resultados.every((r) => r.estado === "reintentar");

  // Jugador de la semana: el que más subió desde el viernes
  // (sin Leetify no se toca: si no, la semana arrancaría vacía)
  const historialNuevo = sinLeetify && historial ? historial : semana.actualizar(historial, jugadores, ahora);
  const datosSemana = {
    anterior: historialNuevo.anterior,
    actual: semana.lider(historialNuevo.base, jugadores),
    cambios: semana.cambios(historialNuevo.base, jugadores),
  };

  const yo = await cliente.yo();
  const propio = (await cliente.mensajes(canalRanking, 50)).find(
    (m) => m.author?.id === yo.id && m.embeds?.[0]?.title?.startsWith("🏆")
  );
  // Sin Leetify y sin nada guardado, el ranking que ya está se deja como está
  if (!sinLeetify || guardados.length) {
    await publicarRanking({
      cliente, pedir, canalRanking, canalVincular, propio, jugadores: [...jugadores, ...guardados], datosSemana, ahora, conImagen, datosViejos: sinLeetify,
    });
  }

  const historialPartidas = canalHistorial
    ? await publicarPartidas({ cliente, pedir, canalHistorial, claveLeetify, jugadores, botId: yo.id, ahora, conImagen, ventanaPartidas })
    : { publicadas: [], partidasPorJugador: [] };
  const partidas = historialPartidas.publicadas.length;

  // Para /forma: las últimas 10 partidas de cada uno (de las listas que ya se consultaron)
  for (const { jugador, partidas: lista } of historialPartidas.partidasPorJugador) {
    if (lista.length) jugador.recientes = recientes(lista, jugador.steamId);
  }

  // Logros: los de perfil (Premier, partidas...) y los de las partidas recién publicadas
  const { registro: registroLogros, anunciar } = logros.actualizarLogros(registroLogrosPrevio, jugadores, historialPartidas.publicadas);
  if (canalHistorial && anunciar.length) await anunciarLogros({ cliente, canalHistorial, anunciar });
  for (const j of jugadores) j.logros = registroLogros[j.usuarioId] ?? [];

  const tiktok = canalClips || canalRedes ? await videosTiktok(usuarioTiktok, pedir) : null;
  const clips = canalClips
    ? await publicarClips({ cliente, canalClips, usuarioTiktok, videos: tiktok?.videos, botId: yo.id, ahora })
    : 0;

  const bump = canalBump ? await recordarBump({ cliente, canalBump, rolBump, botId: yo.id, ahora }) : false;

  const meme = canalMemes ? await publicarMeme({ cliente, pedir, canalMemes, subreddits, memesCada, memesForzar, botId: yo.id, ahora }) : false;

  const streams =
    canalStreams || canalRedes
      ? await streamsYRedes({ cliente, pedir, canalStreams, canalRedes, rolStream, kickExtra, usuarioTiktok, tiktok, botId: yo.id, ahora })
      : 0;

  return {
    registrados: registros.length, enRanking: jugadores.length, partidas, clips, bump, meme, streams,
    historial: historialNuevo,
    // Los videos de TikTok ya consultados: el arranque los guarda para la web
    videosTiktok: tiktok?.videos ?? null,
    // Para /team: las stats de los vinculados (el arranque las guarda)
    jugadores,
    usuariosRegistrados: registros.map((r) => r.usuarioId),
    sinLeetify,
    registroLogros,
    logrosAnunciados: anunciar.length,
  };
}

export const crearPedir = () => (url, cabeceras = {}) =>
  fetch(url, { headers: cabeceras, signal: AbortSignal.timeout(ESPERA_MAXIMA_MS) });

export { idDeCanal } from "./ids.js";

// ---------- Arranque (cuando se corre con `node src/index.js`) ----------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { DISCORD_TOKEN, LEETIFY_API_KEY } = process.env;
  // Acepta el ID solo o como mención (<#123...>), con espacios de más
  const CANAL_VINCULAR = idDeCanal(process.env.CANAL_VINCULAR);
  const CANAL_RANKING = idDeCanal(process.env.CANAL_RANKING);
  const CANAL_HISTORIAL = idDeCanal(process.env.CANAL_HISTORIAL); // opcional
  const CANAL_CLIPS = idDeCanal(process.env.CANAL_CLIPS); // opcional
  const CANAL_BUMP = idDeCanal(process.env.CANAL_BUMP); // opcional
  const ROL_BUMP = idDeCanal(process.env.ROL_BUMP); // opcional (sirve igual para IDs de rol)
  const CANAL_MEMES = idDeCanal(process.env.CANAL_MEMES); // opcional
  const CANAL_STREAMS = idDeCanal(process.env.CANAL_STREAMS); // opcional
  const CANAL_REDES = idDeCanal(process.env.CANAL_REDES); // opcional
  const ROL_STREAM = idDeCanal(process.env.ROL_STREAM); // opcional
  // Ej.: "MemesEnEspanol,csgomemes"
  const SUBS = (process.env.MEMES_SUBREDDITS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  // Mínimo 15 minutos: más seguido no se puede, el bot corre cada 15
  const minutos = Number(process.env.MEMES_CADA_MINUTOS);
  const MEMES_CADA = Number.isFinite(minutos) && minutos > 0 ? Math.max(15, minutos) * 60 * 1000 : undefined;
  const faltan = Object.entries({ DISCORD_TOKEN, CANAL_VINCULAR, CANAL_RANKING })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (faltan.length) {
    console.error(`Faltan variables: ${faltan.join(", ")}. Mirá el README.`);
    process.exit(1);
  }

  const pedir = crearPedir();
  const historial = await semana.leer();
  const registroLogrosPrevio = await logros.leer();
  const datosPrevios = await datosJugadores.leer();
  const resumen = await ejecutar({
    cliente: crearCliente(DISCORD_TOKEN),
    pedir,
    canalVincular: CANAL_VINCULAR,
    canalRanking: CANAL_RANKING,
    canalHistorial: CANAL_HISTORIAL,
    canalClips: CANAL_CLIPS,
    usuarioTiktok: process.env.TIKTOK_USUARIO || undefined,
    canalBump: CANAL_BUMP,
    rolBump: ROL_BUMP,
    canalMemes: CANAL_MEMES,
    subreddits: SUBS.length ? SUBS : undefined,
    memesCada: MEMES_CADA,
    memesForzar: process.env.MEMES_FORZAR === "true",
    canalStreams: CANAL_STREAMS,
    canalRedes: CANAL_REDES,
    rolStream: ROL_STREAM,
    kickExtra: process.env.KICK_EXTRA ?? "",
    conImagen: true,
    registroLogrosPrevio,
    datosPrevios,
    // Para recuperar partidas viejas a mano (Run workflow → horas_historial)
    ventanaPartidas: Number(process.env.HISTORIAL_HORAS) > 0 ? Number(process.env.HISTORIAL_HORAS) * 60 * 60 * 1000 : undefined,
    claveLeetify: LEETIFY_API_KEY,
    historial,
  });
  const cambio = await semana.guardar(resumen.historial, historial);
  await logros.guardar(resumen.registroLogros, registroLogrosPrevio);
  // Para el comando /team (Netlify): las stats de cada vinculado
  // Para /smoke: la lista de lineups de csnades, una vez por día
  try {
    const nuevos = await csnades.actualizarLineups(await csnades.leer(), pedir);
    if (nuevos) await csnades.guardar(nuevos);
  } catch (error) {
    console.warn(`Lineups: ${error.message}`);
  }
  if (resumen.jugadores) {
    await datosJugadores.guardar(datosJugadores.armarDatos(resumen.jugadores, { previo: datosPrevios, registrados: resumen.usuariosRegistrados }));
  }
  // Clips para la página web: si falla, el resto ya se hizo
  const web = await actualizarClipsWeb({
    videos: resumen.videosTiktok,
    usuario: process.env.TIKTOK_USUARIO || "brosss.clips",
    pedir,
  }).catch((error) => (console.warn(`Clips web: ${error.message}`), { cambio: false, portadas: 0 }));
  // Queda como error a la vista en la vuelta de Actions, sin cortar el resto
  if (resumen.sinLeetify) console.log("::error::Leetify no respondió para ningún jugador (ver arriba). El ranking muestra los últimos datos guardados.");
  console.log(
    `Listo: ${resumen.enRanking} de ${resumen.registrados} jugadores en el ranking, ` +
      `${resumen.partidas} partidas nuevas en el historial, ${resumen.clips} clips nuevos${resumen.bump ? ", recordatorio de bump enviado" : ""}${resumen.meme ? ", meme publicado" : ""}${resumen.streams ? `, ${resumen.streams} alertas de stream` : ""}${cambio ? ", historial de la semana actualizado" : ""}${web.cambio ? `, clips de la web actualizados (${web.portadas} portadas nuevas)` : ""}.`
  );
}
