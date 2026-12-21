import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Secretos de las conexiones con Claude.
 *
 * Son opacos: 32 bytes al azar con un prefijo que dice qué son. No llevan nada
 * dentro —ni usuario ni permisos—, así que lo único que vale es lo que la base
 * diga de ellos en el momento de usarlos: revocar una conexión surte efecto en
 * la siguiente llamada, sin esperar a que caduque nada.
 *
 * En la base se guarda su huella SHA-256 y nunca el secreto. Con 256 bits de
 * azar no hace falta un hash lento como el de las contraseñas: no hay
 * diccionario que probar.
 */

const PREFIJO = {
  acceso: "kn_at_",
  refresco: "kn_rt_",
  llave: "kn_llave_",
  codigo: "kn_cod_",
  cliente: "kn_cli_",
} as const;

export type TipoSecreto = keyof typeof PREFIJO;

export function nuevoSecreto(tipo: TipoSecreto): string {
  return `${PREFIJO[tipo]}${randomBytes(32).toString("base64url")}`;
}

/** El prefijo es solo una pista para quien lo lee; no concede nada. */
export function esDeTipo(secreto: string, tipo: TipoSecreto): boolean {
  return secreto.startsWith(PREFIJO[tipo]);
}

export function huella(secreto: string): string {
  return createHash("sha256").update(secreto).digest("hex");
}

export function ultimos4(secreto: string): string {
  return secreto.slice(-4);
}

/** Cuánto vive cada cosa, en milisegundos. */
export const DURACION = {
  /** Entre el «Permitir» y el canje pasan segundos; tres minutos sobran. */
  codigo: 3 * 60 * 1000,
  acceso: 60 * 60 * 1000,
  /** Se renueva en cada uso: solo caduca una conexión que nadie toca en dos meses. */
  refresco: 60 * 24 * 60 * 60 * 1000,
  /**
   * Margen en el que un refresco ya canjeado se sigue aceptando. Claude puede
   * renovar desde dos conversaciones a la vez; sin margen, la segunda tomaría
   * la primera por un robo y tumbaría la conexión.
   */
  margenRotacion: 60 * 1000,
} as const;

/**
 * Comprueba el reto PKCE (S256): el verificador que llega al canjear tiene que
 * ser el que produjo el reto que se presentó al autorizar. Es lo que impide
 * canjear un código interceptado por el camino.
 */
export function retoCumplido(verificador: string, reto: string): boolean {
  // RFC 7636: entre 43 y 128 caracteres del alfabeto sin reservar.
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verificador)) return false;

  const calculado = Buffer.from(createHash("sha256").update(verificador).digest("base64url"));
  const esperado = Buffer.from(reto);
  return calculado.length === esperado.length && timingSafeEqual(calculado, esperado);
}
