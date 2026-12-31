# Evaluar prompts con TypeScript

Compará dos versiones de un prompt con los mismos mensajes de soporte. El modo local usa respuestas y tokens de muestra; el modo real mide llamadas a la Responses API de OpenAI.

## Requisitos

- Git y Node.js 24 o superior, que ejecuta archivos TypeScript directamente. No hay dependencias externas para correrlo. Si querés chequear los tipos, usá `npm install` y `npm run typecheck`.
- Para el modo real: conexión a internet, facturación habilitada, una clave de API y acceso a un modelo de texto compatible con Responses API.
- Una terminal en Linux, macOS o Windows (PowerShell).

## 1. Clonar el repositorio

En Linux, macOS o PowerShell:

```bash
git clone https://github.com/frenchita/prompt-eval-typescript.git
cd prompt-eval-typescript
```

## 2. Ejecutar y verificar la prueba local

```bash
node evaluate.ts
```

Salida esperada con los archivos originales:

```text
A: 4/6 (66.7%) | median: n/a | estimated USD: 0.000324
B: 6/6 (100.0%) | median: n/a | estimated USD: 0.000534
Report: report.json
```

Abrí `report.json` y confirmá que `mode` sea `offline`. Los valores de costo son de muestra y las latencias son nulas. La prueba local no llama a la API ni ejecuta el texto de los prompts: comprueba la corrección y la agregación sobre respuestas fijas. Si agregás casos, cargá sus respuestas de muestra en `DEMO_OUTPUTS` para seguir usando el modo local.

## 3. Configurar una corrida real

Linux y macOS:

```bash
cp .env.example .env
```

Windows:

```powershell
Copy-Item .env.example .env
```

Editá `.env` con un editor de texto. Una variable de entorno existente tiene prioridad sobre el archivo, incluso si está vacía. Usá un valor por línea, sin comentarios al final de la línea.

| Variable | Valor |
| --- | --- |
| `OPENAI_API_KEY` | Clave creada en el proyecto habilitado de la plataforma API de OpenAI. |
| `OPENAI_MODEL` | Identificador de un modelo de texto no razonador disponible en tu proyecto y compatible con Responses API. Si hay una versión fija disponible, usala para mejorar la reproducibilidad. |
| `INPUT_USD_PER_MTOK` | Tarifa estándar del modelo para un millón de tokens de entrada, en USD. |
| `CACHED_INPUT_USD_PER_MTOK` | Tarifa para un millón de tokens de entrada cacheados. Si no aplica y no hay descuento, repetí la tarifa de entrada estándar. |
| `OUTPUT_USD_PER_MTOK` | Tarifa para un millón de tokens de salida. |

Sacá las tarifas de la tabla de precios de la API para el modelo y el nivel de servicio que usás. Ingresalas con punto decimal y sin símbolo de moneda. La cuenta no incluye impuestos ni créditos. No uses datos sensibles en los ejemplos: los mensajes se envían al proveedor en modo real y las respuestas se escriben en el reporte local.

## 4. Correr la comparación real

```bash
node evaluate.ts --live --repeats 3
```

La salida tiene una línea por versión con aciertos sobre intentos, mediana en milisegundos y costo total estimado. Las cifras reales dependen de las respuestas y el uso de la API. Verificá que `report.json` tenga `mode` igual a `live`, el modelo elegido y 18 intentos por versión con el conjunto incluido. En `rows` vas a encontrar el resultado esperado y observado, el estado de la respuesta, la latencia, los tokens y el costo de cada llamada. Una respuesta incompleta o un rechazo no cuentan como acierto. Si una solicitud falla, el proceso termina con código distinto de cero y no genera un reporte nuevo; las solicitudes anteriores pueden haber generado consumo. El programa no crea recursos cloud persistentes.

## Estructura del proyecto

```text
.
├── .env.example      Variables y valores de ejemplo para el modo real.
├── .gitignore        Excluye configuración privada y reportes generados.
├── README.md         Instalación, ejecución y verificación.
├── cases.json        Mensajes de soporte y etiquetas esperadas.
├── evaluate.ts       Ejecutor, corrección exacta y reporte de métricas.
├── package.json      Versión de Node.js y chequeo de tipos.
├── prompts.json      Las dos versiones del prompt.
└── tsconfig.json     Opciones de TypeScript.
```

## Solución de problemas

- `Error: Missing OPENAI_API_KEY`: completá `.env` o configurá la variable antes de activar el modo real. Revisá que el archivo no tenga extensión `.txt`.
- `Error: Invalid INPUT_USD_PER_MTOK`: ingresá un número no negativo con punto decimal, hasta seis decimales y sin unidad. Lo mismo vale para las otras dos tarifas.
- `Error: HTTP 401 (invalid_api_key)`: usá una clave activa del proyecto correcto y comprobá si el entorno está pisando el archivo.
- `Error: HTTP 429 (insufficient_quota)`: revisá presupuesto y facturación. Para `rate_limit_exceeded`, revisá los límites de solicitudes y esperá antes de repetir.
- `Error: HTTP 404 (model_not_found)`: revisá el identificador y que el proyecto tenga acceso a ese modelo.

## Licencia

Dominio público ([The Unlicense](https://unlicense.org)). Podés usar, copiar, modificar, distribuir y vender este código, para lo que quieras, sin pedir permiso y sin nombrar al autor. Ver [LICENSE](LICENSE).

---

📖 Tutorial completo: https://danielsegovia.com/tutoriales/evaluar-prompts-precision-latencia-costo/
