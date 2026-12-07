use crate::security::{compute_cert_fingerprint_hex, crypto_provider, DeviceIdentity};
use crate::storage::friends::{clean_label, valid_device_fp};
use crate::storage::{FriendRecord, JsonFileStorage, StorageBackend};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use rustls::internal::msgs::codec::Codec;
use rustls::{pki_types::CertificateDer, DigitallySignedStruct, SignatureScheme};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Card {
    v: u8,
    fp: String,
    nick: String,
    cert: String,
    signature: String,
}

// Domain separation keeps a card signature distinct from a TLS handshake.
fn card_message(fp: &str, nick: &str) -> Vec<u8> {
    format!("rncf:v1\0{fp}\0{nick}").into_bytes()
}

pub fn encode_card(identity: &DeviceIdentity, nick: &str) -> Result<String, String> {
    let nick = clean_label(nick, 24);
    let fp = identity.fingerprint_sha256.clone();
    let provider = crypto_provider();
    let key = provider
        .key_provider
        .load_private_key(identity.key_der.clone_key())
        .map_err(|e| e.to_string())?;
    let signer = key
        .choose_scheme(&[SignatureScheme::ECDSA_NISTP256_SHA256])
        .ok_or("Unsupported device key")?;
    let signature = signer
        .sign(&card_message(&fp, &nick))
        .map_err(|e| e.to_string())?;
    // TLS DigitallySigned wire encoding (scheme, u16 length, signature).
    let mut signed = u16::from(signer.scheme()).to_be_bytes().to_vec();
    signed.extend_from_slice(&(signature.len() as u16).to_be_bytes());
    signed.extend(signature);
    let card = Card {
        v: 1,
        fp,
        nick,
        cert: B64.encode(&identity.cert_der),
        signature: B64.encode(signed),
    };
    let code = format!(
        "rncf:{}",
        B64.encode(serde_json::to_vec(&card).map_err(|e| e.to_string())?)
    );
    if code.len() > 8192 {
        return Err("Device certificate is too large for a card".into());
    }
    Ok(code)
}

pub fn decode_card(code: &str) -> Result<(String, String), String> {
    let invalid = "Invalid friend card";
    if code.len() > 8192 {
        return Err(invalid.into());
    }
    let bytes = B64
        .decode(code.strip_prefix("rncf:").ok_or(invalid)?)
        .map_err(|_| invalid)?;
    let c: Card = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    if c.v != 1 || !valid_device_fp(&c.fp) || c.nick != clean_label(&c.nick, 24) {
        return Err(invalid.into());
    }
    let cert = CertificateDer::from(B64.decode(c.cert).map_err(|_| invalid)?);
    if compute_cert_fingerprint_hex(cert.as_ref()) != c.fp {
        return Err(invalid.into());
    }
    let sig = DigitallySignedStruct::read_bytes(&B64.decode(c.signature).map_err(|_| invalid)?)
        .map_err(|_| invalid)?;
    if sig.scheme != SignatureScheme::ECDSA_NISTP256_SHA256 {
        return Err(invalid.into());
    }
    rustls::crypto::verify_tls13_signature(
        &card_message(&c.fp, &c.nick),
        &cert,
        &sig,
        &crypto_provider().signature_verification_algorithms,
    )
    .map_err(|_| invalid)?;
    Ok((c.fp, c.nick))
}

pub fn add_card(store: &JsonFileStorage, code: &str) -> Result<FriendRecord, String> {
    let (fp, nick) = decode_card(code)?;
    if fp == store.device_identity()?.fingerprint_sha256 {
        return Err("Cannot add this device".into());
    }
    store.upsert_friend(&fp, &nick)
}
