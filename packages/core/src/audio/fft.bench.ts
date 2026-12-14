import { bench, describe } from "vitest";
import { FFT } from "./fft";

const SIZE = 2048;
const input = new Float32Array(SIZE);
for (let i = 0; i < SIZE; i += 1) {
  input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
}

describe("FFT (JS fallback)", () => {
  const fft = new FFT(SIZE);
  const real = new Float32Array(SIZE);
  const imag = new Float32Array(SIZE);
  const magnitude = new Float32Array(SIZE / 2);

  bench("forward 2048", () => {
    fft.forward(input);
  });

  bench("forwardInto + magnitudeInto 2048", () => {
    fft.forwardInto(input, real, imag);
    fft.getMagnitudeInto(real, imag, magnitude);
  });

  bench("forward + magnitude 2048", () => {
    const { real, imag } = fft.forward(input);
    fft.getMagnitude(real, imag);
  });
});
