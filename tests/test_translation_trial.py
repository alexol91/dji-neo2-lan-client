"""The translation extension bounds horizontal axes without GPS and keeps yaw guards."""
from dataclasses import replace
import pytest
from neo2_control.flight_channel import FlightChannel
from neo2_control.control_transport import FlightChannelBackend
from neo2_control.controller import ControlSupervisor,DecisionJournal,IntentRejected
from neo2_control.flight_connection import FlightConfig
from neo2_control.motion_program import MotionProgram
from neo2_control.program_mission import read_program
from test_yaw_trial import YawWorld,airborne


@pytest.fixture
def rig(tmp_path):
    world=YawWorld(yaw_channel_limit=600)
    world.channel=FlightChannel(clock=lambda:world.now,yaw_trial=True,
        yaw_channel_limit=600,translation_trial=True)
    world.backend=FlightChannelBackend(world.channel,synthetic=True)
    world.channel.bind_transport('127.0.0.1',9003)
    world.feed();world.attest()
    journal=DecisionJournal(tmp_path/'translation.jsonl')
    controller=ControlSupervisor(journal,mode='simulate',backend=world.backend,
        clock=lambda:world.now,yaw_trial=True,translation_trial=True)
    controller.handle('open')
    yield world,controller
    journal.close()


def test_profile_keeps_yaw_trial_limits_without_gps(rig):
    world,controller=rig
    status=controller.status()
    assert status['translation_trial'] is True and status['acquisition_trial'] is False
    assert controller.limits.maximum_flight_seconds==30
    assert controller.limits.maximum_altitude_m==1.5
    assert not world.backend.observation().position_valid


@pytest.mark.parametrize('right,forward',[(0,150),(0,-150),(150,0),(-150,0),(30,-60),(0,250),(-250,0),(0,600),(-600,0)])
def test_bounded_horizontal_axes_reach_native_packet(rig,right,forward):
    world,controller=rig;lease=airborne(world,controller)
    controller.handle('control',{'lease':lease,'sequence':1,'expires_at':world.now+.2,
        'channels':[right,forward,0,0]})
    packet=world.channel.next_packet(world.now,world.sequence.next)
    assert world.channel.can_send(packet.seq,world.now)
    words=int.from_bytes(packet.payload[2:10],'little')
    scale=lambda v:int(v/1000*660+1024)
    assert [(words>>shift)&2047 for shift in (8,19,30,41)]==[scale(right),scale(forward),1024,1024]


@pytest.mark.parametrize('channels',[[601,0,0,0],[0,-601,0,0],[0,0,401,0],[0,0,-401,0],[0,0,0,601]])
def test_out_of_profile_axes_are_refused_by_supervisor_and_wire_queue(rig,channels):
    world,controller=rig;lease=airborne(world,controller)
    with pytest.raises(IntentRejected):
        controller.handle('control',{'lease':lease,'sequence':1,'expires_at':world.now+.2,'channels':channels})
    with pytest.raises(ValueError):world.channel.submit_control(channels,expires_at=world.now+.2)


@pytest.mark.parametrize('change',['horizontal','vertical','altitude','stale'])
def test_final_send_rechecks_queued_axes_height_and_freshness(rig,change):
    world,controller=rig;lease=airborne(world,controller)
    controller.handle('control',{'lease':lease,'sequence':1,'expires_at':world.now+.2,'channels':[0,150,0,0]})
    packet=world.channel.next_packet(world.now,world.sequence.next)
    if change=='horizontal':world.channel.control['channels'][1]=601
    if change=='vertical':world.channel.control['channels'][2]=401
    if change=='altitude':world.channel.observer.sample=replace(world.channel.observer.sample,altitude_m=1.6)
    if change=='stale':world.now+=.51
    assert not world.channel.can_send(packet.seq,world.now)


def test_horizontal_motion_stays_refused_without_translation_extension(tmp_path):
    channel=FlightChannel(yaw_trial=True)
    with pytest.raises(ValueError):channel.submit_control([0,1,0,0],expires_at=1.)
    with pytest.raises(ValueError):FlightChannel(translation_trial=True)
    with pytest.raises(ValueError):FlightChannel(yaw_trial=True,translation_trial=True,acquisition_trial=True)
    with pytest.raises(ValueError):FlightConfig('wlan9','a','b',translation_trial=True)
    with pytest.raises(ValueError):FlightConfig('wlan9','a','b',yaw_trial=True,translation_trial=True,
        acquisition_trial=True)


def test_controller_refuses_channel_profile_mismatch(tmp_path):
    world=YawWorld()
    journal=DecisionJournal(tmp_path/'mismatch.jsonl')
    try:
        with pytest.raises(ValueError,match='translation_trial_channel_profile_mismatch'):
            ControlSupervisor(journal,mode='simulate',backend=world.backend,clock=lambda:world.now,
                yaw_trial=True,translation_trial=True)
    finally:journal.close()


def test_four_direction_program_is_admitted_by_owner(rig):
    from neo2_control.remote_target import RemoteTargetIngress,RemoteTargetRunner
    world,controller=rig;lease=airborne(world,controller)
    program=read_program('examples/programs/translate-4dir.json')
    steps=MotionProgram.from_dict(program).steps
    assert {s.channels for s in steps if any(s.channels)}=={(0,150,0,0),(0,-150,0,0),(150,0,0,0),(-150,0,0,0)}
    runner=RemoteTargetRunner(controller,'a'*48)
    source=RemoteTargetIngress('a'*48,None,1,world.now,world.now+.5)
    result=runner.handle('program_start',{'lease':lease,'program':program},source)
    assert result['accepted'] is True and runner.program is not None


def test_stronger_four_direction_program_stays_within_profile():
    steps=MotionProgram.from_dict(read_program('examples/programs/translate-4dir-250.json')).steps
    assert {s.channels for s in steps if any(s.channels)}=={(0,250,0,0),(0,-250,0,0),(250,0,0,0),(-250,0,0,0)}


def test_independent_owner_receives_translation_profile_without_opening_radio(tmp_path):
    from neo2_control.control_owner import ProcessControllerRuntime
    config=FlightConfig('fixture9',tmp_path/'wlm',tmp_path/'ble',yaw_trial=True,
        translation_trial=True,yaw_channel_limit=600,incident_directory=tmp_path/'incidents')
    runtime=ProcessControllerRuntime(tmp_path/'owner.jsonl',mode='flight',flight_config=config)
    try:
        status=runtime.status()
        assert status['translation_trial'] is True and status['state']=='disconnected'
        assert status['connection']['worker_alive'] is False and not status['connected']
        assert status['limits']['maximum_altitude_m']==1.5 and status['limits']['maximum_flight_seconds']==30
    finally:runtime.close()


def test_ramp_program_and_format_bounds():
    steps=MotionProgram.from_dict(read_program('examples/programs/translate-forward-back-ramp.json')).steps
    assert [s.channels[1] for s in steps if any(s.channels)]==[400,-400,600,-600]
    base={'version':1,'finish':'land'}
    for axes in ({'right':601,'forward':0,'up':0},{'right':0,'forward':0,'up':251}):
        with pytest.raises(ValueError,match='motion_translation_invalid'):
            MotionProgram.from_dict({**base,'steps':[{'kind':'translate','seconds':.4,**axes}]})


def test_ordinary_supervisor_keeps_250_cap_for_wide_programs(tmp_path):
    from neo2_control.controller import ControlLimits
    journal=DecisionJournal(tmp_path/'ordinary.jsonl')
    try:
        from neo2_control.simulator import SimulationBackend
        controller=ControlSupervisor(journal,mode='simulate',backend=SimulationBackend())
        assert controller.limits.maximum_channel==ControlLimits().maximum_channel==250
        with pytest.raises(IntentRejected):controller._validate_channels([0,300,0,0])
    finally:journal.close()


@pytest.mark.parametrize('up',[-400,-200,-100,100,200,400])
def test_bounded_climb_and_descent_reach_native_packet(rig,up):
    world,controller=rig;lease=airborne(world,controller)
    controller.handle('control',{'lease':lease,'sequence':1,'expires_at':world.now+.2,'channels':[0,0,up,0]})
    packet=world.channel.next_packet(world.now,world.sequence.next)
    assert world.channel.can_send(packet.seq,world.now)
