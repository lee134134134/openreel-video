import type { Effect } from "../types/timeline";
import type { Renderer, RendererConfig, RenderLayer } from "./renderer-factory";
import {
  WebGPUEffectsProcessor,
  type EffectsChangeCallback,
} from "./webgpu-effects-processor";
import {
  compositeShaderSource,
  transformShaderSource,
  borderRadiusShaderSource,
  createLayerUniformsBuffer,
  createTransformUniformsBuffer,
  createTransformMatrix,
} from "./shaders";
import { TextureCache, calculateTextureSize } from "./texture-cache";

export class WebGPURenderer implements Renderer {
  readonly type = "webgpu" as const;

  private canvas: OffscreenCanvas;
  private adapter: GPUAdapter | null = null;
  private device: GPUDevice | null = null;
  private context: GPUCanvasContext | null = null;
  private width: number;
  private height: number;
  private _maxTextureCache: number;
  private deviceLostCallbacks: Array<() => void> = [];
  private layers: RenderLayer[] = [];
  private isDeviceLost = false;
  private deviceRecreationInProgress = false;
  private isDestroyed = false;
  private _config: RendererConfig;

  // Double buffering
  private frameBuffers: GPUTexture[] = [];
  private currentFrameBuffer = 0;

  // Reusable staging buffer for GPU -> CPU readback (avoids per-frame alloc)
  // Double-buffered readback staging pool (G2): two slots let the GPU copy
  // into one buffer while the CPU maps/reads the other, removing per-frame
  // allocations and long readback stalls.
  private static readonly READBACK_POOL_SIZE = 2;
  private readbackBuffers: GPUBuffer[] = [];
  private readbackBufferSize = 0;
  private readbackBufferIndex = 0;

  // Pipeline resources
  private compositePipeline: GPURenderPipeline | null = null;
  private transformPipeline: GPURenderPipeline | null = null;
  private borderRadiusPipeline: GPURenderPipeline | null = null;

  // Bind group layouts
  private compositeUniformLayout: GPUBindGroupLayout | null = null;
  private compositeTextureLayout: GPUBindGroupLayout | null = null;
  private transformUniformLayout: GPUBindGroupLayout | null = null;
  private transformTextureLayout: GPUBindGroupLayout | null = null;
  private borderRadiusUniformLayout: GPUBindGroupLayout | null = null;
  private borderRadiusTextureLayout: GPUBindGroupLayout | null = null;

  // Uniform buffers
  private layerUniformBuffer: GPUBuffer | null = null;
  // Per-layer uniform buffer slots + cached bind groups, reused across frames
  // so a multi-layer composite allocates nothing per frame (G1). Distinct
  // buffers per layer also prevent queue.writeBuffer overwriting earlier
  // layers' transforms before the render pass executes.
  private transformUniformBuffers: GPUBuffer[] = [];
  private transformUniformBindGroups: GPUBindGroup[] = [];
  private borderRadiusUniformBuffers: GPUBuffer[] = [];
  private borderRadiusUniformBindGroups: GPUBindGroup[] = [];
  private compositeUniformBindGroup: GPUBindGroup | null = null;
  private textureViews = new WeakMap<GPUTexture, GPUTextureView>();
  private transformTextureBindGroups = new WeakMap<GPUTexture, GPUBindGroup>();
  private borderRadiusTextureBindGroups = new WeakMap<GPUTexture, GPUBindGroup>();
  private compositeTextureBindGroups = new WeakMap<GPUTexture, GPUBindGroup>();

  // Sampler for texture sampling
  private textureSampler: GPUSampler | null = null;

  // Effects processor for GPU-accelerated effects
  private effectsProcessor: WebGPUEffectsProcessor | null = null;

  // Re-render tracking for effects changes
  private effectsChangeCallbacks: EffectsChangeCallback[] = [];
  private currentFrameTexture: GPUTexture | null = null;
  private lastRenderTime = 0;

  // Frame cache for decoded video frames
  private frameCache: TextureCache | null = null;
  private frameCacheHits = 0;
  private frameCacheMisses = 0;

  private renderPipelineRef: GPURenderPipeline | null = null;
  private bindGroupLayoutRef: GPUBindGroupLayout | null = null;

  constructor(config: RendererConfig) {
    this._config = config;
    this.width = config.width;
    this.height = config.height;
    this._maxTextureCache = config.maxTextureCache ?? 500 * 1024 * 1024;
    this.canvas = new OffscreenCanvas(config.width, config.height);
    void this.renderPipelineRef;
    void this.bindGroupLayoutRef;
  }

  /** Get the max texture cache size */
  get maxTextureCache(): number {
    return this._maxTextureCache;
  }

  /** Get the renderer config */
  get config(): RendererConfig {
    return this._config;
  }

  async initialize(): Promise<boolean> {
    try {
      this.isDestroyed = false;
      if (!navigator.gpu) {
        console.warn("[WebGPURenderer] WebGPU not supported");
        return false;
      }

      // Request adapter with high-performance preference
      this.adapter = await navigator.gpu.requestAdapter({
        powerPreference: "high-performance",
      });

      if (!this.adapter) {
        console.warn("[WebGPURenderer] No GPU adapter available");
        return false;
      }

      // Request device with required features
      this.device = await this.adapter.requestDevice({
        requiredFeatures: [],
        requiredLimits: {
          maxTextureDimension2D: Math.max(this.width, this.height, 4096),
          maxBindGroups: 4,
          maxSampledTexturesPerShaderStage: 16,
        },
      });
      this.setupDeviceLossHandling();

      // Configure canvas context
      this.context = this.canvas.getContext("webgpu") as GPUCanvasContext;
      if (!this.context) {
        console.warn("[WebGPURenderer] Failed to get WebGPU context");
        return false;
      }

      const format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure({
        device: this.device,
        format,
        alphaMode: "premultiplied",
      });
      this.createFrameBuffers();
      this.createBindGroupLayouts();
      this.createUniformBuffers();
      this.createTextureSampler();
      await this.initializePipelines();
      this.effectsProcessor = new WebGPUEffectsProcessor({
        device: this.device,
        width: this.width,
        height: this.height,
      });
      await this.effectsProcessor.initialize();
      this.effectsProcessor.onEffectsChange((clipId, effects) => {
        this.triggerReRender(clipId, effects);
      });
      this.frameCache = new TextureCache({
        maxSize: this._maxTextureCache,
        onEvict: (entry) => {
          console.debug(
            `[WebGPURenderer] Evicted frame cache entry: ${entry.clipId}:${entry.frameTime}`,
          );
        },
      });

      return true;
    } catch (error) {
      console.error("[WebGPURenderer] Initialization failed:", error);
      return false;
    }
  }

  private setupDeviceLossHandling(): void {
    if (!this.device) return;
    const observedDevice = this.device;

    observedDevice.lost.then((info: GPUDeviceLostInfo) => {
      // Calling GPUDevice.destroy() resolves `lost` with reason "destroyed".
      // That is an intentional teardown, not a recoverable runtime failure.
      // A superseded device can also resolve after recreation; ignore it too.
      if (this.isDestroyed || this.device !== observedDevice) return;
      console.warn(
        `[WebGPURenderer] Device lost: ${info.reason}`,
        info.message,
      );
      this.isDeviceLost = true;

      for (const callback of this.deviceLostCallbacks) {
        callback();
      }

      if (!this.deviceRecreationInProgress) {
        this.attemptDeviceRecreation().catch((error) => {
          console.error("[WebGPURenderer] Device recreation failed:", error);
        });
      }
    });
  }

  private async attemptDeviceRecreation(): Promise<void> {
    if (this.isDestroyed) return;
    this.deviceRecreationInProgress = true;

    const maxAttempts = 3;
    const delayMs = 1000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (this.isDestroyed) {
        this.deviceRecreationInProgress = false;
        return;
      }

      const success = await this.recreateDevice();
      if (success) {
        this.deviceRecreationInProgress = false;
        return;
      }
    }

    console.error(
      "[WebGPURenderer] Failed to recreate device after multiple attempts",
    );
    this.isDeviceLost = true;
    this.deviceRecreationInProgress = false;
  }

  private createFrameBuffers(): void {
    if (!this.device) return;

    // Clean up existing frame buffers
    for (const buffer of this.frameBuffers) {
      buffer.destroy();
    }
    this.frameBuffers = [];
    for (let i = 0; i < 2; i++) {
      const texture = this.device.createTexture({
        size: { width: this.width, height: this.height },
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      });
      this.frameBuffers.push(texture);
    }
  }

  private createBindGroupLayouts(): void {
    if (!this.device) return;

    // Composite shader uniform layout (group 0)
    this.compositeUniformLayout = this.device.createBindGroupLayout({
      label: "Composite Uniform Layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });

    // Composite shader texture layout (group 1)
    this.compositeTextureLayout = this.device.createBindGroupLayout({
      label: "Composite Texture Layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: "filtering" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float" },
        },
      ],
    });
    this.transformUniformLayout = this.device.createBindGroupLayout({
      label: "Transform Uniform Layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });
    this.transformTextureLayout = this.compositeTextureLayout;

    // Border radius shader uniform layout (group 0)
    this.borderRadiusUniformLayout = this.device.createBindGroupLayout({
      label: "Border Radius Uniform Layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
      ],
    });

    // Border radius shader texture layout (group 1) - same as composite
    this.borderRadiusTextureLayout = this.compositeTextureLayout;

    // Legacy compatibility
    this.bindGroupLayoutRef = this.compositeUniformLayout;
  }

  private createUniformBuffers(): void {
    if (!this.device) return;

    // Layer uniform buffer for composite shader (32 bytes aligned)
    this.layerUniformBuffer = this.device.createBuffer({
      label: "Layer Uniform Buffer",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // Transform / border-radius uniform buffers are allocated lazily per
    // layer slot and cached, together with their bind groups and texture
    // views, so steady-state compositing reuses every GPU object.
    this.transformUniformBuffers = [];
    this.transformUniformBindGroups = [];
    this.borderRadiusUniformBuffers = [];
    this.borderRadiusUniformBindGroups = [];
    this.compositeUniformBindGroup = null;
    this.textureViews = new WeakMap();
    this.transformTextureBindGroups = new WeakMap();
    this.borderRadiusTextureBindGroups = new WeakMap();
    this.compositeTextureBindGroups = new WeakMap();
  }

  private createTextureSampler(): void {
    if (!this.device) return;

    this.textureSampler = this.device.createSampler({
      label: "Texture Sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  private async initializePipelines(): Promise<void> {
    if (!this.device) return;

    const canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    await this.createCompositePipeline(canvasFormat);
    await this.createTransformPipeline("rgba8unorm");
    await this.createBorderRadiusPipeline("rgba8unorm");

    // Legacy compatibility
    this.renderPipelineRef = this.compositePipeline;
  }

  private async createCompositePipeline(
    format: GPUTextureFormat,
  ): Promise<void> {
    if (
      !this.device ||
      !this.compositeUniformLayout ||
      !this.compositeTextureLayout
    )
      return;

    const shaderModule = this.device.createShaderModule({
      label: "Composite Shader",
      code: compositeShaderSource,
    });

    this.compositePipeline = this.device.createRenderPipeline({
      label: "Composite Pipeline",
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [
          this.compositeUniformLayout,
          this.compositeTextureLayout,
        ],
      }),
      vertex: {
        module: shaderModule,
        entryPoint: "vertexMain",
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    });
  }

  private async createTransformPipeline(
    format: GPUTextureFormat,
  ): Promise<void> {
    if (
      !this.device ||
      !this.transformUniformLayout ||
      !this.transformTextureLayout
    )
      return;

    const shaderModule = this.device.createShaderModule({
      label: "Transform Shader",
      code: transformShaderSource,
    });

    this.transformPipeline = this.device.createRenderPipeline({
      label: "Transform Pipeline",
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [
          this.transformUniformLayout,
          this.transformTextureLayout,
        ],
      }),
      vertex: {
        module: shaderModule,
        entryPoint: "vertexMain",
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    });
  }

  private async createBorderRadiusPipeline(
    format: GPUTextureFormat,
  ): Promise<void> {
    if (
      !this.device ||
      !this.borderRadiusUniformLayout ||
      !this.borderRadiusTextureLayout
    )
      return;

    const shaderModule = this.device.createShaderModule({
      label: "Border Radius Shader",
      code: borderRadiusShaderSource,
    });

    this.borderRadiusPipeline = this.device.createRenderPipeline({
      label: "Border Radius Pipeline",
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: [
          this.borderRadiusUniformLayout,
          this.borderRadiusTextureLayout,
        ],
      }),
      vertex: {
        module: shaderModule,
        entryPoint: "vertexMain",
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    });
  }

  isSupported(): boolean {
    return typeof navigator !== "undefined" && "gpu" in navigator;
  }

  destroy(): void {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.deviceRecreationInProgress = false;

    // Destroy effects processor
    if (this.effectsProcessor) {
      this.effectsProcessor.dispose();
      this.effectsProcessor = null;
    }
    if (this.frameCache) {
      this.frameCache.clear();
      this.frameCache = null;
    }

    // Destroy frame buffers
    for (const buffer of this.frameBuffers) {
      buffer.destroy();
    }
    this.frameBuffers = [];

    // Destroy current frame texture
    if (this.currentFrameTexture) {
      this.currentFrameTexture.destroy();
      this.currentFrameTexture = null;
    }

    // Destroy reusable readback staging buffer pool
    for (const buffer of this.readbackBuffers) {
      buffer.destroy();
    }
    this.readbackBuffers = [];
    this.readbackBufferSize = 0;
    this.readbackBufferIndex = 0;

    // Destroy uniform buffers and cached bind groups
    this.layerUniformBuffer?.destroy();
    this.layerUniformBuffer = null;
    for (const buffer of this.transformUniformBuffers) buffer.destroy();
    for (const buffer of this.borderRadiusUniformBuffers) buffer.destroy();
    this.transformUniformBuffers = [];
    this.transformUniformBindGroups = [];
    this.borderRadiusUniformBuffers = [];
    this.borderRadiusUniformBindGroups = [];
    this.compositeUniformBindGroup = null;
    this.textureViews = new WeakMap();
    this.transformTextureBindGroups = new WeakMap();
    this.borderRadiusTextureBindGroups = new WeakMap();
    this.compositeTextureBindGroups = new WeakMap();
    this.compositePipeline = null;
    this.transformPipeline = null;
    this.borderRadiusPipeline = null;
    this.renderPipelineRef = null;
    this.compositeUniformLayout = null;
    this.compositeTextureLayout = null;
    this.transformUniformLayout = null;
    this.transformTextureLayout = null;
    this.borderRadiusUniformLayout = null;
    this.borderRadiusTextureLayout = null;
    this.bindGroupLayoutRef = null;
    this.textureSampler = null;

    // Destroy device
    if (this.device) {
      this.device.destroy();
      this.device = null;
    }

    this.adapter = null;
    this.context = null;
    this.deviceLostCallbacks = [];
    this.effectsChangeCallbacks = [];
    this.layers = [];
    this.frameCacheHits = 0;
    this.frameCacheMisses = 0;
  }

  beginFrame(): void {
    if (!this.device || this.isDeviceLost) return;

    this.layers = [];
    // Swap frame buffers for double-buffering
    this.currentFrameBuffer = 1 - this.currentFrameBuffer;
  }

  renderLayer(layer: RenderLayer): void {
    this.layers.push(layer);
  }

  async endFrame(): Promise<ImageBitmap> {
    if (!this.device || !this.context || this.isDeviceLost) {
      throw new Error("WebGPU device not available");
    }

    const startTime = performance.now();
    const currentTexture = this.context.getCurrentTexture();
    const commandEncoder = this.device.createCommandEncoder({
      label: "Frame Command Encoder",
    });

    // First pass: render to frame buffer (for double-buffering)
    const frameBuffer = this.frameBuffers[this.currentFrameBuffer];
    const frameRenderPass = commandEncoder.beginRenderPass({
      label: "Frame Buffer Render Pass",
      colorAttachments: [
        {
          view: frameBuffer.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    this.renderLayersToPass(frameRenderPass);
    frameRenderPass.end();

    // Second pass: copy frame buffer to swap chain texture
    const presentRenderPass = commandEncoder.beginRenderPass({
      label: "Present Render Pass",
      colorAttachments: [
        {
          view: currentTexture.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    this.renderFrameBufferToScreen(presentRenderPass);
    presentRenderPass.end();

    // Submit commands and wait for completion
    const commandBuffer = commandEncoder.finish();
    this.device.queue.submit([commandBuffer]);

    // Use mapAsync to ensure GPU work is done.
    // Reuse one staging buffer across frames instead of allocating/destroying
    // a fresh GPUBuffer on every readback (L3: removes per-frame GPU churn).
    const bytesPerRow = Math.ceil((this.width * 4) / 256) * 256;
    const buffer = this.acquireReadbackBuffer(bytesPerRow * this.height);

    const copyEncoder = this.device.createCommandEncoder();
    copyEncoder.copyTextureToBuffer(
      { texture: frameBuffer },
      { buffer, bytesPerRow },
      { width: this.width, height: this.height },
    );
    this.device.queue.submit([copyEncoder.finish()]);

    await buffer.mapAsync(1); // GPUMapMode.READ = 1
    const arrayBuffer = buffer.getMappedRange();
    const srcData = new Uint8ClampedArray(arrayBuffer);

    // Copy data accounting for potential padding in bytesPerRow
    const dstData = new Uint8ClampedArray(this.width * this.height * 4);
    const srcBytesPerRow = bytesPerRow;
    const dstBytesPerRow = this.width * 4;

    for (let y = 0; y < this.height; y++) {
      const srcOffset = y * srcBytesPerRow;
      const dstOffset = y * dstBytesPerRow;
      dstData.set(
        srcData.subarray(srcOffset, srcOffset + dstBytesPerRow),
        dstOffset,
      );
    }

    // Keep the staging buffer alive (unmapped) for the next frame; pooled
    // buffers are destroyed in destroy() or re-created only when the required
    // size changes.
    buffer.unmap();

    const imageData = new ImageData(dstData, this.width, this.height);
    this.lastRenderTime = performance.now() - startTime;

    return createImageBitmap(imageData, {
      premultiplyAlpha: "premultiply",
    });
  }

  /**
   * Return a staging buffer of `size` bytes from a small alternating pool.
   * Consecutive frames map different slots so encode/readback can overlap;
   * buffers are allocated once per size and destroyed on resize/teardown.
   */
  private acquireReadbackBuffer(size: number): GPUBuffer {
    if (!this.device) throw new Error("WebGPU device not available");
    if (this.readbackBufferSize !== size) {
      for (const buffer of this.readbackBuffers) {
        buffer.destroy();
      }
      this.readbackBuffers = [];
      this.readbackBufferSize = size;
      this.readbackBufferIndex = 0;
    }
    const slot = this.readbackBufferIndex % WebGPURenderer.READBACK_POOL_SIZE;
    let buffer = this.readbackBuffers[slot];
    if (!buffer) {
      buffer = this.device.createBuffer({
        size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        label: `Frame Readback Staging Buffer ${slot}`,
      });
      this.readbackBuffers[slot] = buffer;
    }
    this.readbackBufferIndex = (slot + 1) % WebGPURenderer.READBACK_POOL_SIZE;
    return buffer;
  }

  /** Cache one GPUTextureView per sampled GPU texture (G1). */
  private getTextureView(texture: GPUTexture): GPUTextureView {
    let view = this.textureViews.get(texture);
    if (!view) {
      view = texture.createView();
      this.textureViews.set(texture, view);
    }
    return view;
  }

  private getCachedTextureBindGroup(
    cache: WeakMap<GPUTexture, GPUBindGroup>,
    layout: GPUBindGroupLayout,
    label: string,
    texture: GPUTexture,
  ): GPUBindGroup {
    let bindGroup = cache.get(texture);
    if (!bindGroup) {
      bindGroup = this.device!.createBindGroup({
        label,
        layout,
        entries: [
          { binding: 0, resource: this.textureSampler! },
          { binding: 1, resource: this.getTextureView(texture) },
        ],
      });
      cache.set(texture, bindGroup);
    }
    return bindGroup;
  }

  /** Lazily allocate a per-layer slot (uniform buffer + bind group) and reuse it. */
  private ensureLayerUniformSlot(
    slot: number,
    kind: "transform" | "borderRadius",
  ): { buffer: GPUBuffer; bindGroup: GPUBindGroup } | null {
    const layout =
      kind === "transform"
        ? this.transformUniformLayout
        : this.borderRadiusUniformLayout;
    if (!this.device || !layout) return null;
    const buffers =
      kind === "transform"
        ? this.transformUniformBuffers
        : this.borderRadiusUniformBuffers;
    const bindGroups =
      kind === "transform"
        ? this.transformUniformBindGroups
        : this.borderRadiusUniformBindGroups;
    let buffer = buffers[slot];
    if (!buffer) {
      buffer = this.device.createBuffer({
        label:
          kind === "transform"
            ? `Transform Uniform Buffer ${slot}`
            : `Border Radius Uniform Buffer ${slot}`,
        size: kind === "transform" ? 96 : 80,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      buffers[slot] = buffer;
    }
    let bindGroup = bindGroups[slot];
    if (!bindGroup) {
      bindGroup = this.device.createBindGroup({
        label:
          kind === "transform"
            ? `Transform Uniform Bind Group ${slot}`
            : `Border Radius Uniform Bind Group ${slot}`,
        layout,
        entries: [{ binding: 0, resource: { buffer } }],
      });
      bindGroups[slot] = bindGroup;
    }
    return { buffer, bindGroup };
  }

  private renderLayersToPass(renderPass: GPURenderPassEncoder): void {
    if (!this.device || !this.textureSampler) return;

    let slot = 0;
    for (const layer of this.layers) {
      // Skip if texture is not a GPUTexture
      if (!layer.texture || !("createView" in layer.texture)) {
        continue;
      }

      const gpuTexture = layer.texture as GPUTexture;
      const hasBorderRadius = layer.borderRadius > 0;
      let processedTexture = gpuTexture;
      if (layer.effects.length > 0 && this.effectsProcessor) {
        processedTexture = this.effectsProcessor.processEffects(
          gpuTexture,
          layer.effects,
        );
      }

      // Choose pipeline based on whether border radius is needed
      if (hasBorderRadius && this.borderRadiusPipeline) {
        this.renderLayerWithBorderRadius(renderPass, processedTexture, layer, slot);
        slot += 1;
      } else if (this.transformPipeline) {
        this.renderLayerWithTransform(renderPass, processedTexture, layer, slot);
        slot += 1;
      }
    }
  }

  private renderLayerWithTransform(
    renderPass: GPURenderPassEncoder,
    texture: GPUTexture,
    layer: RenderLayer,
    slot: number,
  ): void {
    if (
      !this.device ||
      !this.transformPipeline ||
      !this.transformUniformLayout ||
      !this.transformTextureLayout ||
      !this.textureSampler
    ) {
      return;
    }
    const uniformSlot = this.ensureLayerUniformSlot(slot, "transform");
    if (!uniformSlot) return;
    const matrix = createTransformMatrix(
      layer.transform.position,
      layer.transform.scale,
      layer.transform.rotation,
      layer.transform.anchor,
      this.width,
      this.height,
    );
    const uniformData = createTransformUniformsBuffer(
      matrix,
      layer.opacity * layer.transform.opacity,
      layer.borderRadius,
      layer.transform.crop,
    );
    this.device.queue.writeBuffer(
      uniformSlot.buffer,
      0,
      uniformData.buffer as ArrayBuffer,
    );
    const textureBindGroup = this.getCachedTextureBindGroup(
      this.transformTextureBindGroups,
      this.transformTextureLayout,
      "Transform Texture Bind Group",
      texture,
    );
    renderPass.setPipeline(this.transformPipeline);
    renderPass.setBindGroup(0, uniformSlot.bindGroup);
    renderPass.setBindGroup(1, textureBindGroup);

    // Draw quad (6 vertices for 2 triangles)
    renderPass.draw(6);
  }

  private renderLayerWithBorderRadius(
    renderPass: GPURenderPassEncoder,
    texture: GPUTexture,
    layer: RenderLayer,
    slot: number,
  ): void {
    if (
      !this.device ||
      !this.borderRadiusPipeline ||
      !this.borderRadiusUniformLayout ||
      !this.borderRadiusTextureLayout ||
      !this.textureSampler
    ) {
      return;
    }
    const uniformSlot = this.ensureLayerUniformSlot(slot, "borderRadius");
    if (!uniformSlot) return;
    const matrix = createTransformMatrix(
      layer.transform.position,
      layer.transform.scale,
      layer.transform.rotation,
      layer.transform.anchor,
      this.width,
      this.height,
    );
    const normalizedRadius = Math.min(layer.borderRadius / 100, 0.5);
    const uniformData = new Float32Array(20);
    uniformData.set(matrix, 0);
    uniformData[16] = layer.opacity * layer.transform.opacity;
    uniformData[17] = normalizedRadius;
    uniformData[18] = this.width / this.height; // aspect ratio
    uniformData[19] = 0.01; // smoothness for anti-aliasing

    this.device.queue.writeBuffer(
      uniformSlot.buffer,
      0,
      uniformData.buffer as ArrayBuffer,
    );
    const textureBindGroup = this.getCachedTextureBindGroup(
      this.borderRadiusTextureBindGroups,
      this.borderRadiusTextureLayout,
      "Border Radius Texture Bind Group",
      texture,
    );
    renderPass.setPipeline(this.borderRadiusPipeline);
    renderPass.setBindGroup(0, uniformSlot.bindGroup);
    renderPass.setBindGroup(1, textureBindGroup);

    // Draw quad (6 vertices for 2 triangles)
    renderPass.draw(6);
  }

  private renderFrameBufferToScreen(renderPass: GPURenderPassEncoder): void {
    if (
      !this.device ||
      !this.compositePipeline ||
      !this.layerUniformBuffer ||
      !this.compositeUniformLayout ||
      !this.compositeTextureLayout ||
      !this.textureSampler
    ) {
      return;
    }

    const frameBuffer = this.frameBuffers[this.currentFrameBuffer];
    if (!frameBuffer) return;
    const uniformData = createLayerUniformsBuffer(1.0);
    this.device.queue.writeBuffer(
      this.layerUniformBuffer,
      0,
      uniformData.buffer as ArrayBuffer,
    );
    if (!this.compositeUniformBindGroup) {
      this.compositeUniformBindGroup = this.device.createBindGroup({
        label: "Composite Uniform Bind Group",
        layout: this.compositeUniformLayout,
        entries: [{ binding: 0, resource: { buffer: this.layerUniformBuffer } }],
      });
    }

    const textureBindGroup = this.getCachedTextureBindGroup(
      this.compositeTextureBindGroups,
      this.compositeTextureLayout,
      "Composite Texture Bind Group",
      frameBuffer,
    );
    renderPass.setPipeline(this.compositePipeline);
    renderPass.setBindGroup(0, this.compositeUniformBindGroup);
    renderPass.setBindGroup(1, textureBindGroup);

    // Draw full-screen triangle (3 vertices)
    renderPass.draw(3);
  }

  createTextureFromImage(image: ImageBitmap): GPUTexture {
    if (!this.device) {
      throw new Error("WebGPU device not initialized");
    }

    const texture = this.device.createTexture({
      size: { width: image.width, height: image.height },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });

    // Copy image to texture using copyExternalImageToTexture
    this.device.queue.copyExternalImageToTexture(
      { source: image },
      { texture },
      { width: image.width, height: image.height },
    );

    return texture;
  }

  releaseTexture(texture: GPUTexture | WebGLTexture): void {
    if (texture && "destroy" in texture) {
      (texture as GPUTexture).destroy();
    }
  }

  applyEffects(
    texture: GPUTexture | ImageBitmap,
    effects: Effect[],
  ): GPUTexture | ImageBitmap {
    if (
      !this.effectsProcessor ||
      !texture ||
      !("destroy" in texture && "createView" in texture)
    ) {
      return texture;
    }

    return this.effectsProcessor.processEffects(texture as GPUTexture, effects);
  }

  notifyEffectsChanged(clipId: string, effects: Effect[]): void {
    if (this.effectsProcessor) {
      this.effectsProcessor.notifyEffectsChanged(clipId, effects);
    }
  }

  onEffectsReRender(callback: EffectsChangeCallback): void {
    this.effectsChangeCallbacks.push(callback);
  }

  private triggerReRender(clipId: string, effects: Effect[]): void {
    const startTime = performance.now();

    // Notify all registered callbacks
    for (const callback of this.effectsChangeCallbacks) {
      callback(clipId, effects);
    }

    this.lastRenderTime = performance.now() - startTime;

    // Log if re-render exceeds 100ms target
    if (this.lastRenderTime > 100) {
      console.warn(
        `[WebGPURenderer] Re-render took ${this.lastRenderTime.toFixed(
          2,
        )}ms, exceeds 100ms target`,
      );
    }
  }

  getLastRenderTime(): number {
    return this.lastRenderTime;
  }

  getEffectsProcessingTime(): number {
    return this.effectsProcessor?.getLastProcessingTime() ?? 0;
  }

  onDeviceLost(callback: () => void): void {
    this.deviceLostCallbacks.push(callback);
  }

  async recreateDevice(): Promise<boolean> {
    // Keep UI/consumer listeners registered across a device replacement:
    // destroy() tears down GPU resources and clears callbacks, so restore them
    // (and re-attach device-loss handling happens inside initialize()).
    const callbacks = this.deviceLostCallbacks;
    const effectCallbacks = this.effectsChangeCallbacks;
    this.isDeviceLost = false;
    this.destroy();
    this.deviceLostCallbacks = callbacks;
    this.effectsChangeCallbacks = effectCallbacks;
    const ok = await this.initialize();
    if (!ok) this.isDeviceLost = true;
    return ok;
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;

    if (this.context && this.device) {
      const format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure({
        device: this.device,
        format,
        alphaMode: "premultiplied",
      });

      this.createFrameBuffers();

      // Resize effects processor
      if (this.effectsProcessor) {
        this.effectsProcessor.resize(width, height);
      }
    }
  }

  getMemoryUsage(): number {
    // Approximate memory usage based on frame buffers and textures
    const frameBufferSize = this.width * this.height * 4 * 2; // 2 frame buffers, RGBA
    return frameBufferSize;
  }

  getDevice(): GPUDevice | null {
    return this.device;
  }

  isLost(): boolean {
    return this.isDeviceLost;
  }

  getCachedFrame(clipId: string, frameTime: number): GPUTexture | null {
    if (!this.frameCache) return null;

    const texture = this.frameCache.get(clipId, frameTime);
    if (texture) {
      this.frameCacheHits++;
      return texture;
    }

    this.frameCacheMisses++;
    return null;
  }

  cacheFrame(
    clipId: string,
    frameTime: number,
    image: ImageBitmap,
  ): GPUTexture {
    if (!this.device) {
      throw new Error("WebGPU device not initialized");
    }
    const existing = this.getCachedFrame(clipId, frameTime);
    if (existing) {
      return existing;
    }
    const texture = this.createTextureFromImage(image);
    const size = calculateTextureSize(image.width, image.height, "rgba8unorm");
    if (this.frameCache) {
      this.frameCache.set(clipId, frameTime, texture, size);
    }

    return texture;
  }

  hasFrameCached(clipId: string, frameTime: number): boolean {
    return this.frameCache?.has(clipId, frameTime) ?? false;
  }

  evictClipFrames(clipId: string): void {
    this.frameCache?.evict(clipId);
  }

  getFrameCacheStats(): {
    hits: number;
    misses: number;
    hitRate: number;
    memoryUsage: number;
    maxSize: number;
    entryCount: number;
  } {
    const total = this.frameCacheHits + this.frameCacheMisses;
    return {
      hits: this.frameCacheHits,
      misses: this.frameCacheMisses,
      hitRate: total > 0 ? this.frameCacheHits / total : 0,
      memoryUsage: this.frameCache?.getMemoryUsage() ?? 0,
      maxSize: this.frameCache?.getMaxSize() ?? 0,
      entryCount: this.frameCache?.getCount() ?? 0,
    };
  }

  clearFrameCache(): void {
    this.frameCache?.clear();
    this.frameCacheHits = 0;
    this.frameCacheMisses = 0;
  }

  getRenderPipeline(): GPURenderPipeline | null {
    return this.compositePipeline;
  }

  getTransformPipeline(): GPURenderPipeline | null {
    return this.transformPipeline;
  }

  getBorderRadiusPipeline(): GPURenderPipeline | null {
    return this.borderRadiusPipeline;
  }

  arePipelinesInitialized(): boolean {
    return (
      this.compositePipeline !== null &&
      this.transformPipeline !== null &&
      this.borderRadiusPipeline !== null
    );
  }
}
