package com.rmyndharis.openwa.model;

/**
 * Sound attached to a sound sticker (Baileys only): Ogg Opus or MP4/M4A, at most 1 MB and 30
 * seconds. Provide URL or Base64; Base64 wins when both are set and requires Mimetype.
 */
public record StickerSoundRequest(String url, String base64, String mimetype) {

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private String url;
        private String base64;
        private String mimetype;

        public Builder url(String v) {
            this.url = v;
            return this;
        }

        public Builder base64(String v) {
            this.base64 = v;
            return this;
        }

        public Builder mimetype(String v) {
            this.mimetype = v;
            return this;
        }

        public StickerSoundRequest build() {
            return new StickerSoundRequest(url, base64, mimetype);
        }
    }
}
