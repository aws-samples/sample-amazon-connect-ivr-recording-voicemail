// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { ConnectClient, GetContactAttributesCommand, StartTaskContactCommand, DescribeContactCommand } from "@aws-sdk/client-connect";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

// Connect IVR recordings are always PCM 16-bit, 8000 Hz, stereo (2 channels).
// Bytes per second = sample_rate × channels × bytes_per_sample = 8000 × 2 × 2 = 32000
const WAV_BYTES_PER_SECOND = 32000;

// If keeping this many seconds would represent ≥95% of the total recording duration,
// there was no meaningful prior audio to cut — return the full file unchanged.
const MIN_TRIM_RATIO = 0.95;

/**
 * Extracts contact ID from S3 object key using UUID pattern
 * @param {string} key - S3 object key
 * @returns {string|null} Contact ID if found, null otherwise
 */
const extractContactId = (key) => {
    const match = key.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    return match ? match[0] : null;
};

/**
 * Retrieves voicemail contact attributes via GetContactAttributes.
 * @param {ConnectClient} client
 * @param {string} contactId
 * @returns {{ isVoicemail: boolean, destination: string|null, phoneNumber: string|null, voicemailStartTimestamp: number|null }}
 */
const getVoicemailAttributes = async (client, contactId) => {
    try {
        const { Attributes } = await client.send(new GetContactAttributesCommand({
            InstanceId: process.env.INSTANCE_ID,
            InitialContactId: contactId
        }));

        console.log('Contact attributes:', JSON.stringify(Attributes));

        return {
            isVoicemail: Attributes.voicemail === 'true',
            destination: Attributes['voicemail-destination'] || null,
            phoneNumber: Attributes['phoneNumber'] || null,
            voicemailStartTimestamp: Attributes['voicemail-start-timestamp']
                ? parseInt(Attributes['voicemail-start-timestamp'], 10)
                : null
        };
    } catch (error) {
        console.log('Error getting voicemail attributes:', error);
        return { isVoicemail: false, destination: null, phoneNumber: null, voicemailStartTimestamp: null };
    }
};

/**
 * Retrieves DisconnectTimestamp for the contact via DescribeContact.
 * DisconnectTimestamp marks the end of the call and therefore the end of the recording.
 * @param {ConnectClient} client
 * @param {string} contactId
 * @returns {number|null} DisconnectTimestamp as a UNIX epoch in seconds, or null
 */
const getDisconnectTimestamp = async (client, contactId) => {
    try {
        const { Contact } = await client.send(new DescribeContactCommand({
            InstanceId: process.env.INSTANCE_ID,
            ContactId: contactId
        }));

        if (!Contact?.DisconnectTimestamp) return null;

        // DisconnectTimestamp is an ISO 8601 string or a Date — normalise to epoch seconds
        const disconnectMs = new Date(Contact.DisconnectTimestamp).getTime();
        console.log('DisconnectTimestamp:', new Date(disconnectMs).toISOString());
        return Math.floor(disconnectMs / 1000);
    } catch (error) {
        console.log('Error calling DescribeContact:', error);
        return null;
    }
};

/**
 * Reads an S3 object and returns its content as a Buffer.
 * @param {S3Client} client
 * @param {string} bucket
 * @param {string} key
 * @returns {Buffer}
 */
const readS3ObjectAsBuffer = async (client, bucket, key) => {
    const { Body } = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: decodeURIComponent(key) })
    );
    const chunks = [];
    for await (const chunk of Body) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
};

/**
 * Trims a PCM WAV buffer, keeping only the last `keepSeconds` of audio.
 *
 * Connect IVR recordings are PCM 16-bit, 8000 Hz, stereo — 32,000 bytes per second.
 * WAV layout: 44-byte standard header followed by raw PCM data.
 *
 * The trim is computed from the end of the file:
 *   keepSeconds = disconnectTimestamp - voicemailStartTimestamp
 *   byteOffset  = totalDataBytes - (keepSeconds × WAV_BYTES_PER_SECOND)
 *
 * If keepSeconds covers ≥ MIN_TRIM_RATIO of the total duration (meaning there was
 * no meaningful prior audio), the original buffer is returned unchanged.
 *
 * @param {Buffer} wavBuffer - Full WAV file content
 * @param {number} keepSeconds - Seconds of audio to retain (from the end of the file)
 * @returns {Buffer} Trimmed WAV buffer
 */
const trimWav = (wavBuffer, keepSeconds) => {
    if (keepSeconds <= 0) {
        console.log('keepSeconds is zero or negative — returning original file');
        return wavBuffer;
    }

    // Standard PCM WAV header is 44 bytes.
    // data chunk size is stored at bytes 40-43 (little-endian uint32).
    const HEADER_SIZE = 44;
    const existingDataSize = wavBuffer.readUInt32LE(40);
    const totalAudioSeconds = existingDataSize / WAV_BYTES_PER_SECOND;

    // If the voicemail portion is almost all of the recording, skip trimming
    const keepRatio = keepSeconds / totalAudioSeconds;
    if (keepRatio >= MIN_TRIM_RATIO) {
        console.log(`Keep ratio ${keepRatio.toFixed(2)} >= ${MIN_TRIM_RATIO} — no meaningful prior audio, returning full file`);
        return wavBuffer;
    }

    // Bytes to discard from the front of the audio data
    const bytesToDiscard = Math.round((totalAudioSeconds - keepSeconds) * WAV_BYTES_PER_SECOND);

    // Align to a sample frame boundary (4 bytes: 2 channels × 2 bytes per sample)
    const FRAME_SIZE = 4;
    const alignedBytesToDiscard = Math.floor(bytesToDiscard / FRAME_SIZE) * FRAME_SIZE;

    const newDataSize = existingDataSize - alignedBytesToDiscard;
    if (newDataSize <= 0) {
        console.log('Calculated new data size is non-positive — returning original file');
        return wavBuffer;
    }

    console.log(`Trimming WAV: total=${totalAudioSeconds.toFixed(2)}s, keeping=${keepSeconds.toFixed(2)}s, discarding ${alignedBytesToDiscard} bytes from front`);

    const newBuffer = Buffer.concat([
        wavBuffer.slice(0, HEADER_SIZE),
        wavBuffer.slice(HEADER_SIZE + alignedBytesToDiscard)
    ]);

    // Update RIFF chunk size (bytes 4-7) = total file size − 8
    newBuffer.writeUInt32LE(newBuffer.length - 8, 4);
    // Update data chunk size (bytes 40-43)
    newBuffer.writeUInt32LE(newDataSize, 40);

    return newBuffer;
};

/**
 * Writes a buffer to the voicemail S3 bucket with appropriate encryption.
 * @param {S3Client} client
 * @param {string} key - S3 object key
 * @param {Buffer} data
 */
const writeToVoicemailBucket = async (client, key, data) => {
    const params = {
        Bucket: process.env.VOICEMAIL_BUCKET,
        Key: key,
        Body: data,
        ContentType: 'audio/wav',
        ServerSideEncryption: process.env.VOICEMAIL_KMS_KEY_ARN ? 'aws:kms' : 'AES256'
    };

    if (process.env.VOICEMAIL_KMS_KEY_ARN) {
        params.SSEKMSKeyId = process.env.VOICEMAIL_KMS_KEY_ARN;
    }

    await client.send(new PutObjectCommand(params));
};

/**
 * Creates a pre-signed URL for an object in the voicemail bucket (valid for 48 hours).
 * @param {S3Client} client
 * @param {string} key - S3 object key
 * @returns {string|null} Pre-signed URL, or null on error
 */
const createPresignedUrl = async (client, key) => {
    try {
        const params = { Bucket: process.env.VOICEMAIL_BUCKET, Key: key };

        if (process.env.VOICEMAIL_KMS_KEY_ARN) {
            params.ServerSideEncryption = 'aws:kms';
            params.SSEKMSKeyId = process.env.VOICEMAIL_KMS_KEY_ARN;
        }

        return await getSignedUrl(client, new GetObjectCommand(params), { expiresIn: 172800 });
    } catch (error) {
        console.log('Error creating presigned URL:', error);
        return null;
    }
};

/**
 * Creates a task in Amazon Connect for the voicemail notification.
 * @param {ConnectClient} client
 * @param {string} contactId
 * @param {string} recordingUrl - Pre-signed URL for the trimmed recording
 * @param {string} destination - Queue ARN for routing
 * @returns {string|null} New contact ID, or null on error
 */
const createConnectTask = async (client, contactId, recordingUrl, destination) => {
    const taskParams = {
        RelatedContactId: contactId,
        ContactFlowId: process.env.CONTACT_FLOW_ID,
        InstanceId: process.env.INSTANCE_ID,
        Name: "New voicemail",
        References: {
            Recording: {
                Type: "URL",
                Value: recordingUrl
            }
        },
        Attributes: {
            "voicemail-destination": destination
        }
    };

    try {
        console.log('Creating task with params:', JSON.stringify(taskParams));
        const { ContactId } = await client.send(new StartTaskContactCommand(taskParams));
        return ContactId;
    } catch (error) {
        console.log('Error creating Connect task:', error);
        return null;
    }
};

/**
 * Lambda handler for processing voicemail recordings.
 *
 * Flow:
 *   1. Triggered by a new IVR recording in the Connect S3 bucket
 *   2. Confirm the contact is a voicemail (GetContactAttributes)
 *      — also retrieves voicemail-start-timestamp (UNIX epoch seconds)
 *   3. Retrieve DisconnectTimestamp via DescribeContact
 *      — DisconnectTimestamp marks the end of the recording
 *   4. Compute keepSeconds = DisconnectTimestamp − voicemail-start-timestamp
 *      and trim the WAV to retain only the voicemail portion
 *   5. Write the trimmed file to the dedicated voicemail S3 bucket
 *   6. Generate a 48-hour pre-signed URL and create an Amazon Connect task
 *
 * @param {Object} event - Lambda event object
 * @returns {Object} Empty object
 */
export const handler = async (event) => {
    console.log('Event:', JSON.stringify(event));

    const connectClient = new ConnectClient();
    const s3Client = new S3Client();

    for (const record of event.Records) {
        // Only process new object creation events
        if (!['ObjectCreated:Put', 'ObjectCreated:CompleteMultipartUpload'].includes(record.eventName)) {
            continue;
        }

        const s3Key = record.s3.object.key;
        console.log('Processing S3 key:', decodeURI(s3Key));

        // Extract and validate contact ID
        const contactId = extractContactId(s3Key);
        if (!contactId) continue;

        // Confirm voicemail and retrieve voicemail-start-timestamp
        const { isVoicemail, destination, voicemailStartTimestamp } = await getVoicemailAttributes(connectClient, contactId);
        if (!isVoicemail) continue;

        // Read the full recording from the Connect S3 bucket
        let wavBuffer;
        try {
            wavBuffer = await readS3ObjectAsBuffer(s3Client, record.s3.bucket.name, s3Key);
            console.log(`Read ${wavBuffer.length} bytes from source recording`);
        } catch (error) {
            console.log('Error reading source recording from S3:', error);
            continue;
        }

        // Trim: keep only the audio from voicemail-start-timestamp to DisconnectTimestamp
        let trimmedBuffer = wavBuffer;
        if (voicemailStartTimestamp) {
            const disconnectTimestamp = await getDisconnectTimestamp(connectClient, contactId);
            if (disconnectTimestamp) {
                const keepSeconds = disconnectTimestamp - voicemailStartTimestamp;
                console.log(`voicemail-start-timestamp: ${voicemailStartTimestamp}, DisconnectTimestamp: ${disconnectTimestamp}, keeping: ${keepSeconds.toFixed(2)}s`);
                trimmedBuffer = trimWav(wavBuffer, keepSeconds);
            } else {
                console.log('Could not obtain DisconnectTimestamp from DescribeContact — using full file');
            }
        } else {
            console.log('No voicemail-start-timestamp attribute — using full file');
        }

        // Write trimmed recording to the voicemail bucket
        const voicemailKey = decodeURIComponent(s3Key);
        try {
            await writeToVoicemailBucket(s3Client, voicemailKey, trimmedBuffer);
            console.log(`Written ${trimmedBuffer.length} bytes to voicemail bucket: ${voicemailKey}`);
        } catch (error) {
            console.log('Error writing to voicemail bucket:', error);
            continue;
        }

        // Generate pre-signed URL and create Connect task
        const presignedUrl = await createPresignedUrl(s3Client, voicemailKey);
        if (!presignedUrl) continue;

        await createConnectTask(connectClient, contactId, presignedUrl, destination);
    }

    return {};
};
