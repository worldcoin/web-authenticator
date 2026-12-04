// FaceEngine's face occlusion classifier, the model behind the TEE's OcclusionModelValidator.
// These are the bytes World App iOS ships (Sources/FaceAuth/Sources/FaceEngineFaceAuthModel/MLModels/face_occlusion.onnx).
// The browser checks the size and SHA-256 after download, and skips the check when they differ.
// TODO: Confirm this is the revision the biometric-engines worker runs, and publish it at this path on the public
// face-engine model CDN. Until then the download fails and the TEE alone checks occlusion.
export const FACE_OCCLUSION_MODEL = {
  url: "https://wld-ml-face-engine-public.worldcoin.org/assets/models/FaceOcclusion/f3265c807295b772a7e3a68d3badae87f3b633c0/face_occlusion.onnx",
  bytes: 12_878_903,
  sha256: "16504095be653980599def6fc44fcb5595de515ae784c19ebce045f112fe1d30",
} as const;
