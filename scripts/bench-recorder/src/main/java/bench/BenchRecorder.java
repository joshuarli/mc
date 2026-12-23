package bench;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.client.networking.v1.ClientPlayConnectionEvents;
import net.fabricmc.fabric.api.client.rendering.v1.hud.HudElementRegistry;
import net.minecraft.client.Minecraft;
import net.minecraft.resources.Identifier;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.world.phys.Vec3;

import java.io.FileWriter;
import java.io.PrintWriter;
import java.lang.management.ManagementFactory;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

public final class BenchRecorder implements ClientModInitializer {
    private enum Phase { WAIT_JOIN, WARMUP, MEASURE, DONE }

    private Phase phase = Phase.WAIT_JOIN;
    private long phaseStartTick;
    private long tickCount;
    private long lastTickNs;
    private String scene = "traverse";
    private int warmupTicks = 200;
    private int measureTicks = 600;
    private Path outFile;
    private final List<Long> frameNs = new ArrayList<>();
    private final List<Long> tickNs = new ArrayList<>();
    private boolean active;

    @Override
    public void onInitializeClient() {
        String out = System.getProperty("bench.out");
        if (out == null || out.isEmpty()) {
            return;
        }
        active = true;
        outFile = Path.of(out);
        scene = System.getProperty("bench.scene", "traverse");
        warmupTicks = (int) (Double.parseDouble(System.getProperty("bench.warmup", "10")) * 20);
        measureTicks = (int) (Double.parseDouble(System.getProperty("bench.seconds", "30")) * 20);

        HudElementRegistry.addLast(
            Identifier.fromNamespaceAndPath("benchrecorder", "recorder"),
            extractor -> {
                if (phase == Phase.MEASURE) {
                    frameNs.add(System.nanoTime());
                }
            });
        ClientPlayConnectionEvents.JOIN.register((handler, sender, client) -> {
            if (phase == Phase.WAIT_JOIN) {
                phase = Phase.WARMUP;
                phaseStartTick = tickCount;
            }
        });
        ClientTickEvents.END_CLIENT_TICK.register(this::onTick);
    }

    private void onTick(Minecraft client) {
        if (!active || phase == Phase.WAIT_JOIN || phase == Phase.DONE) {
            return;
        }
        tickCount++;
        long now = System.nanoTime();
        if (phase == Phase.MEASURE && lastTickNs != 0) {
            tickNs.add(now - lastTickNs);
        }
        lastTickNs = now;

        LocalPlayer player = client.player;
        if (player != null) {
            driveCamera(player, tickCount);
        }

        long inPhase = tickCount - phaseStartTick;
        if (phase == Phase.WARMUP && inPhase >= warmupTicks) {
            phase = Phase.MEASURE;
            phaseStartTick = tickCount;
            frameNs.clear();
            tickNs.clear();
            lastTickNs = now;
        } else if (phase == Phase.MEASURE && inPhase >= measureTicks) {
            phase = Phase.DONE;
            finish(client);
        }
    }

    private double groundY(LocalPlayer player, double x, double z) {
        try {
            return player.level().getHeight(
                net.minecraft.world.level.levelgen.Heightmap.Types.MOTION_BLOCKING,
                (int) Math.floor(x), (int) Math.floor(z));
        } catch (Exception e) {
            return 0;
        }
    }

    private void driveCamera(LocalPlayer player, long t) {
        double x;
        double y;
        double z;
        float yaw;
        float pitch = 10f;
        switch (scene) {
            case "stationary" -> {
                x = 8;
                z = 8;
                y = Math.max(120, groundY(player, x, z) + 30);
                yaw = (float) Math.toDegrees(Math.atan2(-8, 8)) + (float) (Math.sin(t * 0.005) * 40);
            }
            case "entities" -> {
                x = 24;
                z = 4;
                y = 140;
                yaw = 0f;
                pitch = 42f;
            }
            case "gen" -> {
                double d = t * 1.5;
                x = d;
                z = 0;
                y = Math.max(130, groundY(player, x, z) + 30);
                yaw = -90f;
            }
            default -> {
                double half = 100;
                double speed = 1.5;
                double perimeter = half * 8;
                double d = (t * speed) % perimeter;
                double cx = 0;
                double cz = 0;
                double px;
                double pz;
                double dirx;
                double dirz;
                if (d < half * 2) {
                    px = -half + d;
                    pz = -half;
                    dirx = 1;
                    dirz = 0;
                } else if (d < half * 4) {
                    px = half;
                    pz = -half + (d - half * 2);
                    dirx = 0;
                    dirz = 1;
                } else if (d < half * 6) {
                    px = half - (d - half * 4);
                    pz = half;
                    dirx = -1;
                    dirz = 0;
                } else {
                    px = -half;
                    pz = half - (d - half * 6);
                    dirx = 0;
                    dirz = -1;
                }
                x = cx + px;
                z = cz + pz;
                y = Math.max(120, groundY(player, x, z) + 25);
                yaw = (float) Math.toDegrees(Math.atan2(-dirx, dirz));
            }
        }
        player.setPos(x, y, z);
        player.setDeltaMovement(Vec3.ZERO);
        player.setYRot(yaw);
        player.setXRot(pitch);
        player.setYHeadRot(yaw);
    }

    private void finish(Minecraft client) {
        try {
            Files.createDirectories(outFile.toAbsolutePath().getParent());
            long heapUsed = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage().getUsed();
            try (PrintWriter w = new PrintWriter(new FileWriter(outFile.toFile()))) {
                w.println("# scene=" + scene + " frames=" + frameNs.size() + " ticks=" + tickNs.size()
                    + " heapUsedBytes=" + heapUsed);
                w.println("# frame_delta_ns");
                for (int i = 1; i < frameNs.size(); i++) {
                    w.println(frameNs.get(i) - frameNs.get(i - 1));
                }
                w.println("# tick_delta_ns");
                for (long d : tickNs) {
                    w.println(d);
                }
            }
        } catch (Exception e) {
            System.err.println("bench recorder failed to write output: " + e);
        } finally {
            client.stop();
        }
    }
}
