"use client";

import { useEffect, useState } from "react";
import { diaDeHoy } from "@/lib/plazo-peticion";

export function useHoy() {
  const [hoy, setHoy] = useState(() => diaDeHoy());
  useEffect(() => {
    const actualizar = () => setHoy(diaDeHoy());
    const reloj = window.setInterval(actualizar, 30_000);
    window.addEventListener("focus", actualizar);
    return () => {
      window.clearInterval(reloj);
      window.removeEventListener("focus", actualizar);
    };
  }, []);
  return hoy;
}
