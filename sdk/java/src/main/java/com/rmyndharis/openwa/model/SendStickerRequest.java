package com.rmyndharis.openwa.model;

/** Request body for sending a sticker, optionally with a sound track (Baileys only). */
public record SendStickerRequest(
    String chatId,
    String url,
    String base64,
    String mimetype,
    String filename,
    String caption,
    String quotedMessageId,
    java.util.List<String> mentions,
    StickerSoundRequest sound) {

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private String chatId;
        private String url;
        private String base64;
        private String mimetype;
        private String filename;
        private String caption;
        private String quotedMessageId;
        private java.util.List<String> mentions;
        private StickerSoundRequest sound;

        public Builder chatId(String v) {
            this.chatId = v;
            return this;
        }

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

        public Builder filename(String v) {
            this.filename = v;
            return this;
        }

        public Builder caption(String v) {
            this.caption = v;
            return this;
        }

        /** Quote an earlier message, turning this send into a reply. */
        public Builder quotedMessageId(String v) {
            this.quotedMessageId = v;
            return this;
        }

        /** WIDs to @mention; the caption must also contain the @&lt;number&gt; token. */
        public Builder mentions(java.util.List<String> v) {
            this.mentions = v;
            return this;
        }

        /** Optional sound to play with the sticker (Baileys only). */
        public Builder sound(StickerSoundRequest v) {
            this.sound = v;
            return this;
        }

        public SendStickerRequest build() {
            return new SendStickerRequest(
                chatId, url, base64, mimetype, filename, caption, quotedMessageId, mentions, sound);
        }
    }
}
